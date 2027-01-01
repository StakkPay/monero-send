//! Monero's own test vectors, run against the library functions every payment depends on. `biased_hash` matters most: it
//! was rewritten after the audit, and key images, which decide whether a coin counts as spent, are made with it.

use curve25519_dalek::constants::ED25519_BASEPOINT_TABLE;
use monero_wallet::ed25519::{CompressedPoint, Point, Scalar};

const VECTORS: &str = include_str!("monero-v0.18.5.5.txt");

fn hex32(text: &str) -> [u8; 32] {
  hex::decode(text).unwrap().try_into().unwrap()
}

fn lines(kind: &str) -> Vec<Vec<&'static str>> {
  let found: Vec<Vec<_>> =
    VECTORS.lines().map(|line| line.split(' ').collect::<Vec<_>>()).filter(|words| words[0] == kind).collect();
  assert!(!found.is_empty(), "no vectors for {kind}");
  found
}

#[test]
fn hash_to_point() {
  for words in lines("hash_to_ec") {
    assert_eq!(Point::biased_hash(hex32(words[1])).compress().to_bytes(), hex32(words[2]));
  }
}

#[test]
fn key_images() {
  for words in lines("generate_key_image") {
    let secret: curve25519_dalek::Scalar = Scalar::read(&mut hex32(words[2]).as_slice()).unwrap().into();
    let image = Point::biased_hash(hex32(words[1])).into() * secret;
    assert_eq!(Point::from(image).compress().to_bytes(), hex32(words[3]));
  }
}

#[test]
fn hash_to_scalar() {
  for words in lines("hash_to_scalar") {
    let data = if words[1] == "x" { vec![] } else { hex::decode(words[1]).unwrap() };
    assert_eq!(<[u8; 32]>::from(Scalar::hash(data)), hex32(words[2]));
  }
}

#[test]
fn points_are_read_as_strictly_as_by_monero() {
  for words in lines("generate_key_derivation") {
    let point = CompressedPoint::from(hex32(words[1])).decompress();
    assert_eq!(point.is_some(), words[3] == "true");
    if let Some(point) = point {
      let secret: curve25519_dalek::Scalar = Scalar::read(&mut hex32(words[2]).as_slice()).unwrap().into();
      let shared = (point.into() * secret).mul_by_cofactor();
      assert_eq!(Point::from(shared).compress().to_bytes(), hex32(words[4]));
    }
  }
}

#[test]
fn one_time_keys() {
  for words in lines("derive_public_key") {
    let base = CompressedPoint::from(hex32(words[3])).decompress();
    assert_eq!(base.is_some(), words[4] == "true");
    if let Some(base) = base {
      let mut data = hex32(words[1]).to_vec();
      monero_wallet::io::VarInt::write(&words[2].parse::<u64>().unwrap(), &mut data).unwrap();
      let shared: curve25519_dalek::Scalar = Scalar::hash(data).into();
      let key = &shared * ED25519_BASEPOINT_TABLE + base.into();
      assert_eq!(Point::from(key).compress().to_bytes(), hex32(words[5]));
    }
  }
}
