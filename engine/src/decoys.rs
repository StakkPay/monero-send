//! Hides which coin is spent: every coin is signed for together with 15 others from the chain.
//!
//! `monero-wallet` chooses them the way the official wallet does. It wants to ask a node while it chooses, but this
//! module can't. So a choice runs on what is known so far, and when it needs an output it doesn't know, the answer lists
//! what to fetch. The caller fetches that and asks again with the same randomness, which leads to the same choice.

use core::{
  future::Future,
  ops::{Bound, RangeBounds},
  pin::pin,
  task::{Context, Poll, Waker},
};
use std::{collections::HashMap, sync::Mutex};

use curve25519_dalek::constants::ED25519_BASEPOINT_COMPRESSED;
use monero_wallet::{
  ed25519::{CompressedPoint, Point},
  interface::{EvaluateUnlocked, InterfaceError, ProvidesBlockchainMeta, ProvidesDecoys, TransactionsError},
  OutputWithDecoys, WalletOutput,
};
use rand_chacha::ChaCha20Rng;
use rand_core::SeedableRng;
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::api::{amount, bytes, fail, Outcome};

/// Ring members per coin. Fixed by the network's rules.
pub const RING: u8 = 16;

/// Every this many blocks it is noted where in the bytes we are, so a block is found without reading them all.
const MARK_EVERY: usize = 4096;

/// How many outputs exist up to and including each block, from the first block with hidden amounts to the tip.
///
/// The main network has millions of blocks. Kept as they came they take 3 MB, as sums 20, and this may wait in a phone's
/// memory for as long as a page is open. So the sums are only made when decoys are chosen.
pub struct Distribution {
  first_block: usize,
  tip: usize,
  outputs: u64,
  counts: Vec<u8>,
  /// Where in `counts` every `MARK_EVERY`th block starts, and the outputs before it.
  marks: Vec<(usize, u64)>,
}

/// The next number of a list of varints that was read before without a mistake.
fn next(counts: &mut &[u8]) -> u64 {
  let mut value = 0;
  let mut shift = 0;
  while let Some((byte, rest)) = counts.split_first() {
    *counts = rest;
    value |= u64::from(byte & 0x7f) << shift;
    if byte & 0x80 == 0 {
      break;
    }
    shift += 7;
  }
  value
}

impl Distribution {
  /// Reads: height of the tip, height of the first block, outputs before it (8 bytes each, little-endian), then the
  /// number of outputs of each block as a varint, as nodes send it.
  pub fn read(input: &[u8]) -> Outcome<Self> {
    let number = |at: usize| input.get(at..at + 8).map(|raw| u64::from_le_bytes(raw.try_into().expect("8 bytes")));
    let (Some(tip), Some(first), Some(mut total)) = (number(0), number(8), number(16)) else {
      return fail("bad_input", "the distribution ends too early");
    };
    let (Ok(tip), Ok(first_block)) = (usize::try_from(tip), usize::try_from(first)) else {
      return fail("bad_input", "unreadable height");
    };
    let counts = &input[24..];
    let (mut blocks, mut marks) = (0usize, vec![]);
    let mut rest = counts;
    while !rest.is_empty() {
      if blocks % MARK_EVERY == 0 {
        marks.push((counts.len() - rest.len(), total));
      }
      let Ok(more) = <u64 as monero_wallet::io::VarInt>::read(&mut rest) else {
        return fail("bad_input", "unreadable distribution");
      };
      total = match total.checked_add(more) {
        Some(total) => total,
        None => return fail("bad_input", "more outputs than can exist"),
      };
      blocks += 1;
    }
    if tip.checked_sub(first_block).and_then(|last| last.checked_add(1)) != Some(blocks) {
      return fail("bad_input", "the distribution doesn't end at the tip");
    }
    Ok(Self { first_block, tip, outputs: total, counts: counts.to_vec(), marks })
  }

  pub fn outputs(&self) -> u64 {
    self.outputs
  }

  /// The sum up to every block until this one, as the library wants it.
  fn totals(&self, tip: usize) -> Vec<u64> {
    let blocks = tip + 1 - self.first_block;
    let mut totals = Vec::with_capacity(blocks);
    let mut total = self.marks.first().map_or(0, |(_, before)| *before);
    let mut rest = self.counts.as_slice();
    while totals.len() < blocks {
      total += next(&mut rest);
      totals.push(total);
    }
    totals
  }

  /// The outputs in the block at this height: the first one's index, and the first index after them.
  pub fn block(&self, height: usize) -> Option<(u64, u64)> {
    let at = height.checked_sub(self.first_block).filter(|_| height <= self.tip)?;
    let (start, mut before) = *self.marks.get(at / MARK_EVERY)?;
    let mut rest = &self.counts[start..];
    for _ in 0..at % MARK_EVERY {
      before += next(&mut rest);
    }
    Some((before, before + next(&mut rest)))
  }

  /// The index of a block's first output, when the block holds as many as the nodes said.
  pub fn first_output(&self, height: usize, count: u64) -> Option<u64> {
    self.block(height).filter(|(first, after)| after - first == count).map(|(first, _)| first)
  }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Output {
  index: String,
  key: String,
  commitment: String,
  unlocked: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Ring {
  /// `raw` of the coin, and the block it is in.
  coin: Option<Zeroizing<String>>,
  /// Instead of `coin`: only where it is in the chain. Then the answer lists what will be needed, but there is no ring.
  index: Option<String>,
  height: usize,
  /// The newest block when this choice began. Later blocks don't count for it: with them, the same seed would lead to
  /// other decoys, and nodes would see which output both groups have in common.
  tip: usize,
  /// 32 random bytes, the same in every repeat of this choice and in no other.
  seed: Zeroizing<String>,
  outputs: Vec<Output>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Chosen {
  /// Fetch these outputs, add them, and ask again.
  Need(Vec<String>),
  /// The coin with its decoys, for `sign`.
  Ring(String),
  /// Everything is there for the ring of the coin at this index.
  Ready(bool),
}

struct Known<'a> {
  distribution: &'a Distribution,
  tip: usize,
  outputs: HashMap<u64, Option<[Point; 2]>>,
  missing: Mutex<Vec<u64>>,
}

impl ProvidesBlockchainMeta for Known<'_> {
  async fn latest_block_number(&self) -> Result<usize, InterfaceError> {
    Ok(self.tip)
  }
}

impl ProvidesDecoys for Known<'_> {
  fn ringct_output_distribution(
    &self,
    range: impl Send + RangeBounds<usize>,
  ) -> impl Send + Future<Output = Result<Vec<u64>, InterfaceError>> {
    // The library asks for everything up to the tip it was told. Any other question would be a new version
    // of it, and must not get this answer.
    let whole = range.start_bound() == Bound::Unbounded && range.end_bound() == Bound::Included(&self.tip);
    let answer = if whole {
      Ok(self.distribution.totals(self.tip))
    } else {
      Err(InterfaceError::InternalError("unexpected range".into()))
    };
    core::future::ready(answer)
  }

  fn unlocked_ringct_outputs(
    &self,
    indexes: &[u64],
    _: EvaluateUnlocked,
  ) -> impl Send + Future<Output = Result<Vec<Option<[Point; 2]>>, TransactionsError>> {
    let known: Option<Vec<_>> = indexes.iter().map(|index| self.outputs.get(index).copied()).collect();
    core::future::ready(known.ok_or_else(|| {
      *self.missing.lock().expect("one thread") = indexes.to_vec();
      InterfaceError::InterfaceError("outputs to fetch".into()).into()
    }))
  }
}

/// Runs a future whose every step is ready at once, as all of the above are.
fn now<T>(future: impl Future<Output = T>) -> T {
  match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
    Poll::Ready(value) => value,
    Poll::Pending => unreachable!("nothing here waits"),
  }
}

fn point(text: &str) -> Outcome<Point> {
  match CompressedPoint::from(bytes::<32>(text)?).decompress() {
    Some(point) => Ok(point),
    None => fail("bad_output", "a node sent an output that isn't one"),
  }
}

/// A coin of which only its place is known. Decoys are chosen by the place alone, so the questions are the same as for
/// the real one. It can't be signed for, and its ring never leaves this module.
fn stand_in(index: u64) -> Vec<u8> {
  let mut raw = vec![0; 32 + 8];
  raw.extend(index.to_le_bytes());
  raw.extend(ED25519_BASEPOINT_COMPRESSED.as_bytes());
  // No offset, no mask, no amount; and no lock, address, payment ID or further data.
  raw.resize(raw.len() + 32 + 32 + 8 + 4, 0);
  raw
}

fn coin(request: &Ring) -> Outcome<WalletOutput> {
  let raw = Zeroizing::new(match (&request.coin, &request.index) {
    (Some(coin), None) => hex::decode(&**coin).or_else(|_| fail("bad_input", "unreadable coin"))?,
    (None, Some(index)) => stand_in(amount(index)?),
    _ => return fail("bad_input", "a coin or its place"),
  });
  let mut rest = raw.as_slice();
  match WalletOutput::read(&mut rest) {
    Ok(coin) if rest.is_empty() => Ok(coin),
    _ => fail("bad_input", "unreadable coin"),
  }
}

pub fn ring(distribution: &Distribution, request: &Ring) -> Outcome<Chosen> {
  let (coin, tip) = (coin(request)?, request.tip);
  if tip > distribution.tip || tip < request.height {
    return fail("bad_input", "a choice from another chain");
  }
  // A wrong index would put someone else's output in the coin's place.
  let index = coin.index_on_blockchain();
  if !distribution.block(request.height).is_some_and(|(first, after)| first <= index && index < after) {
    return fail("bad_output", "the coin isn't where the nodes said");
  }
  let mut outputs = HashMap::new();
  for output in &request.outputs {
    let member = if output.unlocked { Some([point(&output.key)?, point(&output.commitment)?]) } else { None };
    outputs.insert(amount(&output.index)?, member);
  }
  if request.index.is_some() {
    // The library compares what the nodes say about the coin with the coin itself. Here that has to wait for the real one.
    if let Some(member) = outputs.get_mut(&index) {
      *member = Some([coin.key(), coin.commitment().commit()]);
    }
  }
  let known = Known { distribution, tip, outputs, missing: Mutex::default() };
  let mut random = ChaCha20Rng::from_seed(*Zeroizing::new(bytes(&request.seed)?));
  let chosen = now(OutputWithDecoys::new(&mut random, &known, RING, tip, coin));
  let missing = known.missing.into_inner().expect("one thread");
  match chosen {
    Ok(_) if request.index.is_some() => Ok(Chosen::Ready(true)),
    Ok(ring) => Ok(Chosen::Ring(hex::encode(Zeroizing::new(ring.serialize())))),
    Err(_) if !missing.is_empty() => Ok(Chosen::Need(missing.iter().map(u64::to_string).collect())),
    Err(error) => fail("bad_output", error),
  }
}
