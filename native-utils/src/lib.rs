#![deny(clippy::all)]

// Small, pure functions of the API's hot paths, working on bytes the caller owns: no copy in, no
// allocation out (results go to a typed array the caller reuses), synchronous since each call is short.

use napi::bindgen_prelude::*;
use napi_derive::napi;

mod hits;

/// Locates the hits of an Elasticsearch `_search` response arriving in parts. One scanner per response.
#[napi]
pub struct HitScanner {
  inner: hits::Scanner,
}

#[napi]
impl HitScanner {
  #[napi(constructor)]
  #[allow(clippy::new_without_default)]
  pub fn new() -> Self {
    HitScanner {
      inner: hits::Scanner::default(),
    }
  }

  /// Scans `part` from byte `from`. Writes in `out`: [0] the offset just after the `[` opening the hits
  /// array, [1] the offset of the `]` closing it (each -1 when not in this part), [2] where the scan
  /// stopped (the part's length, or less when `out` filled up: call again from there), then hit starts
  /// and ends (exclusive), alternating across parts. Returns the number of boundaries written from [3].
  #[napi]
  pub fn scan(&mut self, part: &[u8], from: u32, mut out: Int32ArraySlice) -> Result<u32> {
    // SAFETY: the call is synchronous on the JS thread, nothing else can touch `out` meanwhile
    let out = unsafe { out.as_mut() };
    if out.len() <= hits::FIRST_BOUNDARY {
      return Err(Error::from_reason(
        "hit scanner: out needs room for one boundary at least",
      ));
    }
    let from = from as usize;
    if from > part.len() {
      return Err(Error::from_reason(
        "hit scanner: from is past the end of the part",
      ));
    }
    Ok(self.inner.scan(part, from, out) as u32)
  }
}
