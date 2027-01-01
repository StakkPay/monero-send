//! Finds and signs Monero, and does nothing else.
//!
//! The module imports nothing. It cannot open a connection, read a clock or make a random number: blocks, answers from
//! nodes and randomness are handed in, results are handed back. So whatever goes wrong in here, a key has no way out
//! except through the return value of a call, and those are listed in `api.rs`.
//!
//! No cryptography is written here. Scanning, choosing decoys, building and signing are done by `monero-wallet`; this
//! crate feeds it, keeps the keys between calls, and verifies every signature it made before letting it out.

mod api;
mod decoys;
mod scan;
mod sign;
mod wallet;

pub use api::{answer, Op};

/// Reserves `length` bytes for the caller to write an input into. `call` takes them back.
#[no_mangle]
pub extern "C" fn reserve(length: usize) -> *mut u8 {
  Box::leak(vec![0u8; length].into_boxed_slice()).as_mut_ptr()
}

/// Runs one operation on the bytes the caller wrote, and wipes them. Returns the address of the answer: its length as
/// four little-endian bytes, then the JSON. The caller gives it back with `release`.
///
/// # Safety
/// `input` and `length` must come from one `reserve` that wasn't used for a call yet.
#[no_mangle]
pub unsafe extern "C" fn call(op: u32, input: *mut u8, length: usize) -> *mut u8 {
  let input = zeroize::Zeroizing::new(Vec::from_raw_parts(input, length, length));
  let answer = answer(op, &input);
  let mut framed = Vec::with_capacity(4 + answer.len());
  framed.extend(u32::try_from(answer.len()).expect("answers are far below 4 GB").to_le_bytes());
  framed.extend(answer.as_bytes());
  Box::leak(framed.into_boxed_slice()).as_mut_ptr()
}

/// Wipes and frees an answer.
///
/// # Safety
/// `answer` must come from `call` and not have been released yet.
#[no_mangle]
pub unsafe extern "C" fn release(answer: *mut u8) {
  let length = u32::from_le_bytes([*answer, *answer.add(1), *answer.add(2), *answer.add(3)]);
  let length = 4 + usize::try_from(length).expect("this answer was in memory");
  drop(zeroize::Zeroizing::new(Vec::from_raw_parts(answer, length, length)));
}
