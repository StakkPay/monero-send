//! Reads one block, or one transaction of it.
//!
//! For a whole block, the answer names the block by the hash worked out from its own bytes, which covers the ids of its transactions, but not
//! what is in them: nodes don't send what that would take. So the caller has to compare the hash with the chain, and get
//! the same transactions from several nodes. Even then a made-up coin can't be spent: its ring is asked for again.

use monero_wallet::{
  block::Block,
  interface::ScannableBlock,
  transaction::{Input, Pruned, Timelock, Transaction, TransactionPrefix},
  WalletOutput,
};
use serde::Serialize;

use crate::{
  api::{fail, Outcome},
  decoys::Distribution,
  wallet::Wallet,
};

/// The network rules this was written and tested for (since August 2022). An upgrade changes what a payment looks like,
/// so nothing is read or signed past it until this library was updated.
const NEWEST_RULES: u8 = 16;

/// A coin as the caller keeps it. `raw` is all that is needed to spend it, apart from the spend key.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Coin {
  raw: String,
  key: String,
  key_image: String,
  txid: String,
  output: u64,
  global_index: String,
  amount: String,
  /// Which address of account 0 was paid; 0 is the main address.
  address: u32,
  /// The sender's extra lock, by block or by time. Block rewards always have one.
  unlock_block: Option<usize>,
  unlock_time: Option<u64>,
}

#[derive(Serialize)]
pub struct Scanned {
  height: usize,
  hash: String,
  prev: String,
  time: u64,
  coins: Vec<Coin>,
  /// Key images of our coins this block spends.
  spent: Vec<String>,
}

/// Takes the next `length` bytes off the front.
fn take<'a>(input: &mut &'a [u8], length: usize) -> Outcome<&'a [u8]> {
  if length > input.len() {
    return fail("bad_input", "the block ends too early");
  }
  let (part, rest) = input.split_at(length);
  *input = rest;
  Ok(part)
}

fn take_u32(input: &mut &[u8]) -> Outcome<usize> {
  let raw = take(input, 4)?.try_into().expect("took 4 bytes");
  Ok(usize::try_from(u32::from_le_bytes(raw)).expect("usize holds a u32 here"))
}

/// How many outputs of the kind we can spend a block adds to the chain.
fn outputs_in(block: &Block, transactions: &[Transaction<Pruned>]) -> u64 {
  let count = |version: u8, outputs: usize| if version == 1 { 0 } else { outputs as u64 };
  let miner = block.miner_transaction();
  let paid = transactions.iter().map(|tx| count(tx.version(), tx.prefix().outputs.len()));
  count(miner.version(), miner.prefix().outputs.len()) + paid.sum::<u64>()
}

fn read_block(mut raw: &[u8]) -> Outcome<Block> {
  // The version is the first byte. Look before parsing: a newer block may not parse at all.
  if raw.first().is_some_and(|version| *version > NEWEST_RULES) {
    return fail("network_upgraded", "the Monero network was upgraded");
  }
  match Block::read(&mut raw) {
    Ok(block) if raw.is_empty() => Ok(block),
    Ok(_) => fail("bad_block", "the block has extra bytes"),
    Err(_) => fail("bad_block", "unreadable block"),
  }
}

/// The block and its transactions from: block length, block, number of transactions, and per transaction its length and
/// its bytes without signatures. Lengths are 4 bytes, little-endian.
fn read(distribution: &Distribution, mut input: &[u8]) -> Outcome<ScannableBlock> {
  let length = take_u32(&mut input)?;
  let block = read_block(take(&mut input, length)?)?;
  if take_u32(&mut input)? != block.transactions.len() {
    return fail("bad_block", "transactions are missing");
  }
  let mut transactions = Vec::with_capacity(block.transactions.len());
  for _ in &block.transactions {
    let length = take_u32(&mut input)?;
    let mut raw = take(&mut input, length)?;
    match Transaction::<Pruned>::read(&mut raw) {
      Ok(transaction) if raw.is_empty() => transactions.push(transaction),
      _ => return fail("bad_block", "unreadable transaction"),
    }
  }
  if !input.is_empty() {
    return fail("bad_block", "bytes after the last transaction");
  }
  // Where the block's outputs are in the chain comes from what several nodes said, not from whoever sent the block.
  let count = outputs_in(&block, &transactions);
  let Some(first) = distribution.first_output(block.number(), count) else {
    return fail("bad_distribution", "the block holds another number of outputs than the nodes said");
  };
  let output_index_for_first_ringct_output = Some(first);
  Ok(ScannableBlock { block, transactions, output_index_for_first_ringct_output })
}

/// One transaction with what proves it: its block in full (length, block), its place among the block's transactions, how
/// many outputs the block has before it (8 bytes), the hash of the part left out, and its bytes without that part.
///
/// The transaction's id is worked out from its bytes and has to be the one at that place in the block, so the block's
/// hash covers every byte of it. Only the number of outputs before it has no proof. If that is wrong, the coin gets a
/// wrong place in the chain, somebody else's output is there, and choosing its ring fails.
fn read_proof(distribution: &Distribution, mut input: &[u8]) -> Outcome<(Block, ScannableBlock)> {
  let length = take_u32(&mut input)?;
  let block = read_block(take(&mut input, length)?)?;
  let place = take_u32(&mut input)?;
  let before = u64::from_le_bytes(take(&mut input, 8)?.try_into().expect("took 8 bytes"));
  let left_out = take(&mut input, 32)?.try_into().expect("took 32 bytes");
  let transaction = match Transaction::<Pruned>::read(&mut input) {
    Ok(transaction) if input.is_empty() => transaction,
    _ => return fail("bad_block", "unreadable transaction"),
  };
  let id = transaction.hash_with_prunable_hash(left_out);
  if id.is_none() || id != block.transactions.get(place).copied() {
    return fail("bad_block", "the transaction isn't in the block");
  }

  let outputs = transaction.prefix().outputs.len() as u64;
  let miner = outputs_in(&block, &[]);
  let first = distribution
    .block(block.number())
    .filter(|(first, after)| before >= miner && before.checked_add(outputs).is_some_and(|end| end <= after - first))
    .and_then(|(first, _)| first.checked_add(before));
  if first.is_none() {
    return fail("bad_distribution", "the block holds fewer outputs than that");
  }
  // The library reads whole blocks. This one holds only our transaction: its reward pays nobody.
  let nobody = TransactionPrefix {
    additional_timelock: Timelock::None,
    inputs: vec![Input::Gen(block.number())],
    outputs: vec![],
    extra: vec![],
  };
  let reward = Transaction::V2 { prefix: nobody, proofs: None };
  let Some(only) = Block::new(block.header.clone(), reward, id.into_iter().collect()) else {
    return fail("bad_block", "the block can't be cut down");
  };
  Ok((block, ScannableBlock { block: only, transactions: vec![transaction], output_index_for_first_ringct_output: first }))
}

/// Where the output with this key is in the chain: the key (32 bytes), then a transaction as `read_proof` takes it.
pub fn place(distribution: &Distribution, mut input: &[u8]) -> Outcome<u64> {
  let key = take(&mut input, 32)?;
  let (_, only) = read_proof(distribution, input)?;
  let outputs = &only.transactions[0].prefix().outputs;
  match (outputs.iter().position(|output| output.key.to_bytes() == key), only.output_index_for_first_ringct_output) {
    (Some(at), Some(first)) => Ok(first + at as u64),
    _ => fail("bad_block", "the transaction has no such output"),
  }
}

fn describe(wallet: &Wallet, output: &WalletOutput) -> Outcome<Coin> {
  let (unlock_block, unlock_time) = match output.additional_timelock() {
    Timelock::None => (None, None),
    Timelock::Block(block) => (Some(block), None),
    Timelock::Time(time) => (None, Some(time)),
  };
  Ok(Coin {
    raw: hex::encode(output.serialize()),
    key: hex::encode(output.key().compress().to_bytes()),
    key_image: hex::encode(wallet.key_image(output.key(), output.key_offset())?),
    txid: hex::encode(output.transaction()),
    output: output.index_in_transaction(),
    global_index: output.index_on_blockchain().to_string(),
    amount: output.commitment().amount.to_string(),
    address: output.subaddress().map_or(0, |index| index.address()),
    unlock_block,
    unlock_time,
  })
}

pub fn block(wallet: &mut Wallet, distribution: &Distribution, input: &[u8]) -> Outcome<Scanned> {
  let block = read(distribution, input)?;
  let found = scan(wallet, &block)?;
  report(wallet, &block.block, &block.transactions, &found)
}

/// What a proven transaction holds, and its id as worked out from its bytes.
#[derive(Serialize)]
pub struct Proven {
  txid: String,
  /// The key images of all coins it spends, ours or not: which are ours may only be known later.
  inputs: Vec<String>,
  #[serde(flatten)]
  read: Scanned,
}

pub fn proof(wallet: &mut Wallet, distribution: &Distribution, input: &[u8]) -> Outcome<Proven> {
  let (block, only) = read_proof(distribution, input)?;
  let id = only.block.transactions[0];
  let found = scan(wallet, &only)?;
  let inputs = only.transactions[0].prefix().inputs.iter();
  let inputs = inputs.filter_map(|input| match input {
    Input::ToKey { key_image, .. } => Some(hex::encode(key_image.to_bytes())),
    Input::Gen(_) => None,
  });
  Ok(Proven { txid: hex::encode(id), inputs: inputs.collect(), read: report(wallet, &block, &only.transactions, &found)? })
}

fn scan(wallet: &mut Wallet, block: &ScannableBlock) -> Outcome<Vec<WalletOutput>> {
  wallet.watch_past(wallet.last_address);
  loop {
    let found = match wallet.scanner.scan(block.clone()) {
      Ok(found) => found.ignore_additional_timelock(),
      Err(error) => return fail("bad_block", error),
    };
    // A payment near the end of the addresses we look for moves the end. The same block may pay one of the new ones.
    let last = found.iter().filter_map(WalletOutput::subaddress).map(|index| index.address()).max();
    if !last.is_some_and(|last| wallet.watch_past(last)) {
      return Ok(found);
    }
  }
}

fn report(wallet: &mut Wallet, block: &Block, transactions: &[Transaction<Pruned>], found: &[WalletOutput]) -> Outcome<Scanned> {
  let mut coins = vec![];
  for output in found {
    let coin = describe(wallet, output)?;
    wallet.key_images.insert(crate::api::bytes(&coin.key_image)?);
    coins.push(coin);
  }
  let mut spent = vec![];
  for transaction in transactions {
    for input in &transaction.prefix().inputs {
      if let Input::ToKey { key_image, .. } = input {
        if wallet.key_images.contains(&key_image.to_bytes()) {
          spent.push(hex::encode(key_image.to_bytes()));
        }
      }
    }
  }
  Ok(Scanned {
    height: block.number(),
    hash: hex::encode(block.hash()),
    prev: hex::encode(block.header.previous),
    time: block.header.timestamp,
    coins,
    spent,
  })
}
