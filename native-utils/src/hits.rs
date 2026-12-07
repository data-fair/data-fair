// Locates the hits of an Elasticsearch `_search` response as it arrives in parts, without copying any byte:
// the caller keeps the parts and slices them at the offsets written in `out`.
//
// Three phases: the prefix (up to the `[` of the real `"hits": [`), the hits array (each hit is an object at
// depth 0 of the array), the tail (from the `]` closing the array). JSON strings are skipped whole with
// memchr: their contents are most of a hit's bytes, and an escaped quote never ends one. Every piece of
// state (inside a string, after a backslash, brace depth, partial `"hits"` key) carries over to the next
// part, so a part may end anywhere.

use memchr::{memchr2, memchr3};

const QUOTE: u8 = b'"';
const BACKSLASH: u8 = b'\\';
const OBRACE: u8 = b'{';
const CBRACE: u8 = b'}';
const OBRACKET: u8 = b'[';
const CBRACKET: u8 = b']';
const COLON: u8 = b':';
const HITS: &[u8; 4] = b"hits";

// layout of `out`: where the hits array opens (just after its `[`) and closes (its `]`) in this part, or -1;
// where the scan stopped (the part's length, unless `out` filled up); then hit starts and ends, alternating
pub const ARRAY_START: usize = 0;
pub const ARRAY_END: usize = 1;
pub const SCANNED_TO: usize = 2;
pub const FIRST_BOUNDARY: usize = 3;

#[derive(Default, Clone, Copy, PartialEq)]
enum Phase {
  #[default]
  Prefix,
  Array,
  Tail,
}

#[derive(Default, Clone, Copy, PartialEq)]
enum Expect {
  #[default]
  Nothing,
  Colon,
  Bracket,
}

#[derive(Default)]
pub struct Scanner {
  phase: Phase,
  in_str: bool,
  esc: bool,
  depth: i32,
  // prefix only: brackets, and the string being read as a candidate `hits` key
  bracket_depth: i32,
  key_len: u32,
  key_ok: bool,
  expect: Expect,
}

// Most strings and most gaps between them are a few bytes long (keys, short values, numbers): an inline
// look at the first bytes finds their end before a memchr call would have been set up.
const INLINE_SCAN: usize = 16;

// the next quote or backslash of a string's contents, from `i`
#[inline(always)]
fn find_in_string(b: &[u8], i: usize) -> Option<usize> {
  let lim = (i + INLINE_SCAN).min(b.len());
  for (j, &c) in b.iter().enumerate().take(lim).skip(i) {
    if c == QUOTE || c == BACKSLASH {
      return Some(j);
    }
  }
  if lim >= b.len() {
    return None;
  }
  memchr2(QUOTE, BACKSLASH, &b[lim..]).map(|k| lim + k)
}

// the next quote or brace of a hit, outside strings, from `i`
#[inline(always)]
fn find_in_hit(b: &[u8], i: usize) -> Option<usize> {
  let lim = (i + INLINE_SCAN).min(b.len());
  for (j, &c) in b.iter().enumerate().take(lim).skip(i) {
    if c == QUOTE || c == OBRACE || c == CBRACE {
      return Some(j);
    }
  }
  if lim >= b.len() {
    return None;
  }
  memchr3(QUOTE, OBRACE, CBRACE, &b[lim..]).map(|k| lim + k)
}

fn is_ws(c: u8) -> bool {
  c == b' ' || c == b'\n' || c == b'\r' || c == b'\t'
}

impl Scanner {
  /// Scans `b` from `from`, returns the number of boundaries written from `out[FIRST_BOUNDARY]`.
  pub fn scan(&mut self, b: &[u8], from: usize, out: &mut [i32]) -> usize {
    out[ARRAY_START] = -1;
    out[ARRAY_END] = -1;
    out[SCANNED_TO] = b.len() as i32;
    let mut i = from;
    if self.phase == Phase::Prefix {
      match self.scan_prefix(b, i) {
        Some(start) => {
          out[ARRAY_START] = start as i32;
          self.phase = Phase::Array;
          self.in_str = false;
          self.esc = false;
          self.depth = 0;
          i = start;
        }
        None => return 0,
      }
    }
    if self.phase == Phase::Tail {
      return 0;
    }
    self.scan_array(b, i, out)
  }

  // the inner `hits` key is the 4-byte string `hits` at brace depth 2 (root object, then the `hits`
  // envelope), outside any array; a lookalike inside a string or an escaped key never matches
  fn scan_prefix(&mut self, b: &[u8], from: usize) -> Option<usize> {
    let mut i = from;
    while i < b.len() {
      let c = b[i];
      i += 1;
      if self.in_str {
        if self.esc {
          self.esc = false;
          self.key_ok = false;
        } else if c == BACKSLASH {
          self.esc = true;
          self.key_ok = false;
        } else if c == QUOTE {
          self.in_str = false;
          if self.key_ok && self.key_len == 4 && self.depth == 2 && self.bracket_depth == 0 {
            self.expect = Expect::Colon;
          }
        } else {
          if self.key_len >= 4 || c != HITS[self.key_len as usize] {
            self.key_ok = false;
          }
          self.key_len = self.key_len.saturating_add(1);
        }
        continue;
      }
      match self.expect {
        Expect::Colon | Expect::Bracket if is_ws(c) => continue,
        Expect::Colon if c == COLON => {
          self.expect = Expect::Bracket;
          continue;
        }
        Expect::Bracket if c == OBRACKET => {
          self.expect = Expect::Nothing;
          return Some(i);
        }
        _ => self.expect = Expect::Nothing,
      }
      match c {
        QUOTE => {
          self.in_str = true;
          self.key_len = 0;
          self.key_ok = true;
        }
        OBRACE => self.depth += 1,
        CBRACE => self.depth -= 1,
        OBRACKET => self.bracket_depth += 1,
        CBRACKET => self.bracket_depth -= 1,
        _ => {}
      }
    }
    None
  }

  fn scan_array(&mut self, b: &[u8], from: usize, out: &mut [i32]) -> usize {
    let len = b.len();
    let cap = out.len();
    let mut n = FIRST_BOUNDARY;
    let mut i = from;
    let mut d = self.depth;
    loop {
      if self.in_str {
        if self.esc {
          if i >= len {
            break;
          }
          self.esc = false;
          i += 1;
        }
        match find_in_string(b, i) {
          None => break,
          Some(p) => {
            if b[p] == QUOTE {
              self.in_str = false;
              i = p + 1;
            } else if p + 1 >= len {
              // the escaped byte is in the next part
              self.esc = true;
              break;
            } else {
              i = p + 2;
              continue;
            }
          }
        }
      }
      if i >= len {
        break;
      }
      if d > 0 {
        // inside a hit: only strings and braces matter
        match find_in_hit(b, i) {
          None => break,
          Some(p) => {
            match b[p] {
              QUOTE => self.in_str = true,
              OBRACE => d += 1,
              _ => {
                if d == 1 {
                  if n == cap {
                    out[SCANNED_TO] = p as i32;
                    self.depth = d;
                    return n - FIRST_BOUNDARY;
                  }
                  out[n] = (p + 1) as i32;
                  n += 1;
                }
                d -= 1;
              }
            }
            i = p + 1;
          }
        }
      } else {
        // between hits: commas and whitespace, the next hit, or the end of the array
        match b[i] {
          OBRACE => {
            if n == cap {
              out[SCANNED_TO] = i as i32;
              self.depth = d;
              return n - FIRST_BOUNDARY;
            }
            out[n] = i as i32;
            n += 1;
            d = 1;
          }
          // a string directly in the array is not ES output, skipped all the same
          QUOTE => self.in_str = true,
          CBRACKET => {
            out[ARRAY_END] = i as i32;
            self.phase = Phase::Tail;
            self.depth = d;
            return n - FIRST_BOUNDARY;
          }
          _ => {}
        }
        i += 1;
      }
    }
    self.depth = d;
    n - FIRST_BOUNDARY
  }
}
