//! The keys between calls.

use std::collections::HashSet;

use curve25519_dalek::constants::ED25519_BASEPOINT_TABLE;
use monero_wallet::{
  address::{Network, SubaddressIndex},
  ed25519::{Point, Scalar},
  Scanner, ViewPair,
};
use serde::Serialize;
use zeroize::Zeroizing;

use crate::api::{fail, Outcome};

/// How far past the last used address we look for payments, as the official wallet does (SUBADDRESS_LOOKAHEAD_MINOR).
const LOOKAHEAD: u32 = 200;

#[derive(Serialize)]
pub struct Opened {
  /// The main address, so the caller can see the keys are the ones it meant.
  address: String,
}

pub struct Wallet {
  pub spend_key: Zeroizing<Scalar>,
  pub pair: ViewPair,
  pub scanner: Scanner,
  pub key_images: HashSet<[u8; 32]>,
  /// The highest address handed out, as far as we know.
  pub last_address: u32,
  /// Up to here payments are looked for. That takes some work per address, which a wallet that only signs never needs.
  addresses: u32,
}

fn secret(mut raw: &[u8]) -> Outcome<Zeroizing<Scalar>> {
  match Scalar::read(&mut raw) {
    Ok(key) if key != Scalar::ZERO => Ok(Zeroizing::new(key)),
    _ => fail("bad_key", "not a Monero private key"),
  }
}

/// Reads: the private spend key and view key (32 bytes each), the highest address of account 0 handed out so far (4 bytes,
/// little-endian), and the key images of coins found earlier (32 bytes each), to notice when a block spends them. Bytes and
/// not text, because JavaScript can overwrite bytes but not text.
pub fn open(input: &[u8]) -> Outcome<(Wallet, Opened)> {
  if input.len() < 68 || (input.len() - 68) % 32 != 0 {
    return fail("bad_input", "keys of another length");
  }
  let (keys, rest) = input.split_at(64);
  let (last_address, images) = rest.split_at(4);
  let spend_key = secret(&keys[..32])?;
  let view_key = secret(&keys[32..])?;
  let public = Point::from(&Zeroizing::new((*spend_key).into()) as &curve25519_dalek::Scalar * ED25519_BASEPOINT_TABLE);
  let pair = ViewPair::new(public, view_key).or_else(|error| fail("bad_key", error))?;
  let key_images = images.chunks_exact(32).map(|image| image.try_into().expect("32 bytes")).collect();
  let address = pair.legacy_address(Network::Mainnet).to_string();
  let scanner = Scanner::new(pair.clone());
  let last_address = u32::from_le_bytes(last_address.try_into().expect("4 bytes"));
  Ok((Wallet { spend_key, pair, scanner, key_images, last_address, addresses: 0 }, Opened { address }))
}

impl Wallet {
  /// Looks for payments to the addresses up to `LOOKAHEAD` past this one. True when that added any.
  pub fn watch_past(&mut self, address: u32) -> bool {
    let until = address.saturating_add(LOOKAHEAD);
    let more = until > self.addresses;
    while self.addresses < until {
      self.addresses += 1;
      // (0, 0) is the main address, which the scanner always knows and which isn't a subaddress.
      self.scanner.register_subaddress(
        SubaddressIndex::new(0, self.addresses).expect("only (0, 0) is no subaddress"),
      );
    }
    more
  }

  /// The key image of one of our coins: what the network will see once it is spent. Each coin has exactly one.
  /// This is the same calculation, with the same check, as `SignableTransaction::sign` does for its inputs.
  pub fn key_image(&self, key: Point, key_offset: Scalar) -> Outcome<[u8; 32]> {
    let spend: Zeroizing<curve25519_dalek::Scalar> = Zeroizing::new((*self.spend_key).into());
    let secret = Zeroizing::new(*spend + key_offset.into());
    if Point::from(&*secret * ED25519_BASEPOINT_TABLE) != key {
      return fail("not_ours", "this coin belongs to another wallet");
    }
    let generator = Point::biased_hash(key.compress().to_bytes()).into();
    Ok(Point::from(generator * *secret).compress().to_bytes())
  }
}
