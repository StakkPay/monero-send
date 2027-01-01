//! The calls JavaScript can make. Everything that leaves the module is one of the answers here.

use std::cell::RefCell;

use serde::{de::DeserializeOwned, Serialize};
use zeroize::Zeroizing;

use crate::{decoys, scan, sign, wallet};

/// What went wrong, as a short code the caller can act on, and words for a developer. Never holds a key.
#[derive(Debug)]
pub struct Failure {
  pub code: &'static str,
  pub detail: String,
}

pub type Outcome<T> = Result<T, Failure>;

pub fn fail<T>(code: &'static str, detail: impl ToString) -> Outcome<T> {
  Err(Failure { code, detail: detail.to_string() })
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u32)]
pub enum Op {
  /// Takes the keys. Reading, signing and forgetting need it first; what decoys are chosen by is no secret.
  Open = 1,
  /// Reads one block: which coins it brought us, and which of ours it spent. Needs the distribution.
  Scan = 2,
  /// Takes the number of outputs in every block: where a coin is in the chain, and what decoys are chosen by.
  Distribution = 3,
  /// Chooses decoys for one coin. Answers which outputs it must know first, until it knows them all.
  Ring = 4,
  /// Builds, signs and verifies one transaction. The only call that uses the spend key for a signature.
  Sign = 5,
  /// Forgets the keys.
  Close = 6,
  /// Reads one transaction, proven to be in its block. Needs the distribution.
  Proof = 7,
  /// Where in the chain one output of a proven transaction is. Needs the distribution, but no keys.
  Place = 8,
}

#[derive(Default)]
struct State {
  wallet: Option<wallet::Wallet>,
  distribution: Option<decoys::Distribution>,
}

thread_local! {
  static STATE: RefCell<State> = RefCell::default();
}

/// Bytes of a fixed length, written as hex.
pub fn bytes<const N: usize>(text: &str) -> Outcome<[u8; N]> {
  let mut out = [0; N];
  match hex::decode_to_slice(text, &mut out) {
    Ok(()) => Ok(out),
    Err(_) => fail("bad_input", "expected hex of another length"),
  }
}

/// A whole amount in piconero. Amounts travel as text: JavaScript numbers cannot hold them exactly.
pub fn amount(text: &str) -> Outcome<u64> {
  text.parse().or_else(|_| fail("bad_input", "expected a whole amount"))
}

fn read<T: DeserializeOwned>(input: &[u8]) -> Outcome<T> {
  // serde's own message could quote the input, and with it a key.
  serde_json::from_slice(input).or_else(|_| fail("bad_input", "unreadable request"))
}

fn write(value: &impl Serialize) -> Outcome<Zeroizing<String>> {
  serde_json::to_string(value).map(Zeroizing::new).or_else(|_| fail("bad_input", "unwritable answer"))
}

fn run(op: u32, input: &[u8]) -> Outcome<Zeroizing<String>> {
  STATE.with_borrow_mut(|state| {
    if op == Op::Open as u32 {
      let (wallet, opened) = wallet::open(input)?;
      state.wallet = Some(wallet);
      return write(&opened);
    }
    if op == Op::Close as u32 {
      *state = State::default();
      return write(&true);
    }
    if op == Op::Distribution as u32 {
      // Never two at a time: they are large.
      state.distribution = None;
      let distribution = state.distribution.insert(decoys::Distribution::read(input)?);
      return write(&distribution.outputs().to_string());
    }
    if op == Op::Ring as u32 {
      let Some(distribution) = &state.distribution else { return fail("not_open", "no distribution") };
      return write(&decoys::ring(distribution, &read(input)?)?);
    }
    if op == Op::Place as u32 {
      let Some(distribution) = &state.distribution else { return fail("not_open", "no distribution") };
      return write(&scan::place(distribution, input)?.to_string());
    }
    let Some(wallet) = &mut state.wallet else { return fail("not_open", "no wallet is open") };
    if op == Op::Sign as u32 {
      return write(&sign::transaction(wallet, &read(input)?, input)?);
    }
    let Some(distribution) = &state.distribution else { return fail("not_open", "no distribution") };
    if op == Op::Scan as u32 {
      return write(&scan::block(wallet, distribution, input)?);
    }
    if op == Op::Proof as u32 {
      return write(&scan::proof(wallet, distribution, input)?);
    }
    fail("bad_input", "unknown operation")
  })
}

/// The answer to one call: `{"ok": …}` or `{"error": code, "detail": words}`.
pub fn answer(op: u32, input: &[u8]) -> Zeroizing<String> {
  Zeroizing::new(match run(op, input) {
    Ok(value) => format!("{{\"ok\":{}}}", *value),
    Err(failure) => {
      serde_json::json!({ "error": failure.code, "detail": failure.detail }).to_string()
    }
  })
}
