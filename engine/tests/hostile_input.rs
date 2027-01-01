//! Whatever comes in, the answer is an error with a code: never a panic, and never the input quoted back.

use monero_send_engine::{answer, Op};
use rand_chacha::ChaCha20Rng;
use rand_core::{RngCore, SeedableRng};

const SPEND: &str = "981d477fb18897fa1f784c89721a9d600bf283f06b89cb018a077f41dcefef0f";

fn call(op: Op, input: &[u8]) -> String {
  answer(op as u32, input).to_string()
}

fn error(answer: &str) -> String {
  let value: serde_json::Value = serde_json::from_str(answer).unwrap();
  value["error"].as_str().unwrap_or_else(|| panic!("no error in {answer}")).to_owned()
}

/// Private keys, the last address, and no key images.
fn keys(spend: &str, view: &str) -> Vec<u8> {
  [hex::decode(spend).unwrap(), hex::decode(view).unwrap(), vec![3, 0, 0, 0]].concat()
}

fn open() {
  assert!(call(Op::Open, &keys(SPEND, SPEND)).starts_with(r#"{"ok":{"address":"4"#));
}

#[test]
fn nothing_works_before_the_keys_are_given() {
  for op in [Op::Scan, Op::Proof, Op::Ring, Op::Place, Op::Sign] {
    assert_eq!(error(&call(op, b"{}")), "not_open");
  }
  // How many outputs there are is known to everyone, so it may come first. That opens nothing else.
  assert_eq!(call(Op::Distribution, &distribution(4, 2, 7, &[1, 0, 3])), r#"{"ok":"11"}"#);
  for op in [Op::Scan, Op::Proof, Op::Sign] {
    assert_eq!(error(&call(op, b"{}")), "not_open");
  }
}

#[test]
fn bad_keys_are_refused_and_never_quoted() {
  let zero = "0".repeat(64);
  let order = "edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010";
  for bad in [zero.as_str(), order, &"f".repeat(64)] {
    for [spend, view] in [[bad, SPEND], [SPEND, bad]] {
      let answer = call(Op::Open, &keys(spend, view));
      assert_eq!(error(&answer), "bad_key");
      assert!(!answer.contains(SPEND) && !answer.contains(bad), "{answer}");
    }
  }
  let whole = keys(SPEND, SPEND);
  for length in (0..whole.len()).chain([whole.len() + 1, whole.len() + 31]) {
    let mut input = whole.clone();
    input.resize(length, 1);
    let answer = call(Op::Open, &input);
    assert_eq!(error(&answer), "bad_input");
    assert!(!answer.contains(SPEND));
  }
}

fn distribution(tip: u64, first: u64, base: u64, blocks: &[u8]) -> Vec<u8> {
  [&tip.to_le_bytes(), &first.to_le_bytes(), &base.to_le_bytes(), blocks].concat()
}

#[test]
fn a_distribution_has_to_fit_the_chain() {
  open();
  assert_eq!(call(Op::Distribution, &distribution(4, 2, 7, &[1, 0, 3])), r#"{"ok":"11"}"#);
  let huge = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 1];
  for bad in [
    distribution(5, 2, 7, &[1, 0, 3]),
    distribution(3, 2, 7, &[1, 0, 3]),
    distribution(u64::MAX, 0, 0, &[1]),
    distribution(2, 2, 7, &[0x80]),
    distribution(2, 2, 1, &huge),
    vec![0; 23],
  ] {
    assert_eq!(error(&call(Op::Distribution, &bad)), "bad_input");
  }
}

#[test]
fn a_newer_network_is_told_apart_from_a_broken_block() {
  open();
  call(Op::Distribution, &distribution(0, 0, 0, &[1]));
  assert_eq!(error(&call(Op::Scan, &[3, 0, 0, 0, 17, 17, 0])), "network_upgraded");
  assert_eq!(error(&call(Op::Scan, &[3, 0, 0, 0, 16, 16, 0])), "bad_block");
  assert_eq!(error(&call(Op::Proof, &[3, 0, 0, 0, 17, 17, 0])), "network_upgraded");
  assert_eq!(error(&call(Op::Proof, &[3, 0, 0, 0, 16, 16, 0])), "bad_block");
}

#[test]
fn random_bytes_never_panic() {
  open();
  call(Op::Distribution, &distribution(9, 0, 0, &[2; 10]));
  let mut random = ChaCha20Rng::from_seed([7; 32]);
  for round in 0..30_000 {
    let mut input = vec![0; (random.next_u32() % 300) as usize];
    random.fill_bytes(&mut input);
    if round % 2 == 0 && input.len() > 60 {
      // Past the length and the version, so that the parser gets to see it.
      let length = u32::try_from(input.len() - 4).unwrap();
      input[..4].copy_from_slice(&length.to_le_bytes());
      input[4..6].copy_from_slice(&[16, 16]);
    }
    error(&call(Op::Scan, &input));
    error(&call(Op::Proof, &input));
    error(&call(Op::Place, &input));
  }
  // A coin that can't be read yet has only its place, and only one that exists.
  let seed = "11".repeat(32);
  for coin in [r#""index":"20""#, r#""index":"-1""#, r#""index":5"#, r#""index":"5","coin":"00""#, r#""coin":"00""#, r#""height":1"#] {
    let request = format!(r#"{{{coin},"height":9,"tip":9,"seed":"{seed}","outputs":[]}}"#);
    error(&call(Op::Ring, request.as_bytes()));
  }
  // Nor may its decoys be chosen by blocks that aren't there, or from before it was.
  for (tip, wanted) in [("10", "bad_input"), ("1", "bad_input"), ("-1", "bad_input")] {
    let request = format!(r#"{{"index":"5","height":2,"tip":{tip},"seed":"{seed}","outputs":[]}}"#);
    assert_eq!(error(&call(Op::Ring, request.as_bytes())), wanted);
  }
  for op in [Op::Ring, Op::Sign] {
    for input in ["", "[]", "{", "null", "\u{0}", r#"{"rings":[],"network":"mainnet"}"#] {
      error(&call(op, input.as_bytes()));
    }
  }
  assert_eq!(error(&answer(99, b"")), "bad_input");
}
