//! Builds and signs one transaction, then checks its proofs as the network will.

use std::collections::HashMap;

use monero_wallet::{
  address::{AddressType, MoneroAddress, Network},
  ed25519::CompressedPoint,
  interface::FeeRate,
  ringct::{RctPrunable, RctType},
  send::{Change, SendError, SignableTransaction, TransactionKeys},
  transaction::{Input, Transaction},
  OutputWithDecoys,
};
use hkdf::Hkdf;
use rand_chacha::ChaCha20Rng;
use rand_core::SeedableRng;
use serde::{Deserialize, Serialize};
use sha2::Sha512;
use zeroize::Zeroizing;

use crate::{
  api::{amount, bytes, fail, Outcome},
  wallet::Wallet,
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Sign {
  /// Coins with their decoys, from `ring`.
  rings: Vec<Zeroizing<String>>,
  network: String,
  address: String,
  /// What the recipient gets, in piconero. Missing: everything the coins hold, less the fee.
  amount: Option<String>,
  fee_per_byte: String,
  fee_rounding: String,
  /// 64 fresh random bytes. `randomness` says what happens should they ever repeat.
  seed: Zeroizing<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Signed {
  transaction: String,
  txid: String,
  amount: String,
  fee: String,
  /// The transaction's own private key. With it anyone can see what the recipient got, so it stays on this device; the
  /// independent check needs it.
  transaction_key: String,
}

fn network(name: &str) -> Outcome<Network> {
  match name {
    "mainnet" => Ok(Network::Mainnet),
    "stagenet" => Ok(Network::Stagenet),
    "testnet" => Ok(Network::Testnet),
    _ => fail("bad_input", "unknown network"),
  }
}

fn recipient(request: &Sign) -> Outcome<MoneroAddress> {
  match MoneroAddress::from_str(network(&request.network)?, &request.address) {
    Ok(address) => match address.kind() {
      AddressType::Legacy | AddressType::LegacyIntegrated(_) | AddressType::Subaddress => Ok(address),
      // A format only monero-oxide wallets read. Other wallets would not see the money.
      AddressType::Featured { .. } => fail("bad_address", "unsupported kind of address"),
    },
    Err(error) => fail("bad_address", error),
  }
}

fn coins(request: &Sign) -> Outcome<Vec<OutputWithDecoys>> {
  let mut coins = vec![];
  for ring in &request.rings {
    let raw = Zeroizing::new(hex::decode(&**ring).or_else(|_| fail("bad_input", "unreadable ring"))?);
    match OutputWithDecoys::read(&mut raw.as_slice()) {
      Ok(coin) => coins.push(coin),
      Err(_) => return fail("bad_input", "unreadable ring"),
    }
  }
  Ok(coins)
}

fn plan(error: &SendError) -> crate::api::Failure {
  let code = match error {
    SendError::NotEnoughFunds { .. } => "not_enough",
    SendError::TooLargeTransaction => "too_large",
    _ => "unsignable",
  };
  crate::api::Failure { code, detail: error.to_string() }
}

/// What a transaction's secrets are made from: HKDF (RFC 5869) with SHA-512, the random bytes as salt, the spend key as the
/// secret and the whole request, word for word, as the context. This is the usual way to hedge signatures against bad
/// random numbers (as in RFC 6979, section 3.6, and BIP 340): if the browser's are good, so is the result. If they repeat or
/// somebody knows them, nobody can compute the result without the spend key, and it differs for every other request.
fn randomness(wallet: &Wallet, seed: &[u8; 64], request: &[u8]) -> Zeroizing<[u8; 64]> {
  let key = Zeroizing::new(<[u8; 32]>::from(*wallet.spend_key));
  let mut out = Zeroizing::new([0; 64]);
  Hkdf::<Sha512>::new(Some(seed), &*key)
    .expand_multi_info(&[b"monero-send transaction 1", request], &mut *out)
    .expect("64 bytes are one block");
  out
}

/// `whole`: the bytes `request` was read from.
pub fn transaction(wallet: &Wallet, request: &Sign, whole: &[u8]) -> Outcome<Signed> {
  let address = recipient(request)?;
  let coins = coins(request)?;
  let Some(rate) = FeeRate::new(amount(&request.fee_per_byte)?, amount(&request.fee_rounding)?) else {
    return fail("bad_input", "impossible fee");
  };
  let seed = randomness(wallet, &*Zeroizing::new(bytes(&request.seed)?), whole);
  // Two halves for two uses: what the library derives the transaction's keys from, and the randomness of the signatures.
  let keys_from = Zeroizing::new(<[u8; 32]>::try_from(&seed[..32]).expect("half of 64"));
  let mut random = ChaCha20Rng::from_seed(seed[32..].try_into().expect("half of 64"));

  let build = |amount: u64| {
    SignableTransaction::new(
      RctType::ClsagBulletproofPlus,
      keys_from.clone(),
      coins.clone(),
      vec![(address, amount)],
      // What is left goes back to our main address, as in the official wallet. There always is such an output, even for
      // nothing: the network wants two, and dropping it would hand the rest to the miner.
      Change::new(wallet.pair.clone(), None),
      vec![],
      rate,
    )
  };
  let asked = match &request.amount {
    Some(text) => amount(text)?,
    None => {
      // The fee depends on the size, and amounts take the same room whatever they are. So the fee of sending the least
      // is the fee of sending it all.
      let fee = build(1).map_err(|error| plan(&error))?.necessary_fee();
      let mut total = 0u64;
      for coin in &coins {
        total = match total.checked_add(coin.commitment().amount) {
          Some(total) => total,
          None => return fail("unsignable", "more than all Monero"),
        };
      }
      match total.checked_sub(fee) {
        Some(rest) if rest > 0 => rest,
        _ => return fail("not_enough", "the coins don't cover the fee"),
      }
    }
  };
  if asked == 0 {
    return fail("bad_input", "nothing to send");
  }
  let unsigned = build(asked).map_err(|error| plan(&error))?;
  let fee = unsigned.necessary_fee();
  let spent = coins.iter().map(|coin| (coin.key(), coin.commitment().commit())).collect();
  let transaction_key =
    TransactionKeys::new(&keys_from, spent).next().expect("an endless source of keys");
  let signed = unsigned.sign(&mut random, &wallet.spend_key).map_err(|error| plan(&error))?;

  let raw = signed.serialize();
  verify(wallet, &coins, &raw, &mut random)?;
  Ok(Signed {
    transaction: hex::encode(&raw),
    txid: hex::encode(signed.hash()),
    amount: asked.to_string(),
    fee: fee.to_string(),
    transaction_key: hex::encode(Zeroizing::new(<[u8; 32]>::from(*transaction_key))),
  })
}

/// Reads the finished bytes back and verifies every signature and the range proof. A signature that came out wrong, from
/// a bug or a memory fault, could tell the spend key to whoever sees it: it must not leave this module.
fn verify(wallet: &Wallet, coins: &[OutputWithDecoys], raw: &[u8], random: &mut ChaCha20Rng) -> Outcome<()> {
  let broken = |detail: &str| fail("bad_signature", detail);
  let mut rest = raw;
  let Ok(transaction) = Transaction::read(&mut rest) else { return broken("unreadable transaction") };
  if !rest.is_empty() || transaction.serialize() != raw {
    return broken("the transaction doesn't read back the same");
  }
  let mut rings: HashMap<CompressedPoint, Vec<[CompressedPoint; 2]>> = HashMap::new();
  for coin in coins {
    let image = CompressedPoint::from(wallet.key_image(coin.key(), coin.key_offset())?);
    let ring = coin.decoys().ring().iter().map(|[key, commitment]| [key.compress(), commitment.compress()]);
    rings.insert(image, ring.collect());
  }
  let Some(message) = transaction.signature_hash() else { return broken("nothing was signed") };
  let Transaction::V2 { prefix, proofs: Some(proofs) } = &transaction else { return broken("no proofs") };
  let RctPrunable::Clsag { clsags, pseudo_outs, bulletproof } = &proofs.prunable else {
    return broken("another kind of proof");
  };
  if clsags.len() != coins.len() || pseudo_outs.len() != coins.len() || prefix.inputs.len() != coins.len() {
    return broken("another number of signatures");
  }
  for ((input, clsag), pseudo_out) in prefix.inputs.iter().zip(clsags).zip(pseudo_outs) {
    let Input::ToKey { key_image, .. } = input else { return broken("another kind of input") };
    let Some(ring) = rings.remove(key_image) else { return broken("an input isn't one of the coins") };
    if clsag.verify(ring, key_image, pseudo_out, &message).is_err() {
      return broken("a signature is wrong");
    }
  }
  if !bulletproof.verify(random, &proofs.base.commitments) {
    return broken("the range proof is wrong");
  }
  Ok(())
}
