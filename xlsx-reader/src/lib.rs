#![deny(clippy::all)]

use napi::bindgen_prelude::*;
use napi_derive::napi;
use std::any::Any;
use std::panic::{catch_unwind, AssertUnwindSafe};

mod convert;

// a panic must surface as a JS exception, unwinding across the FFI boundary aborts the Node process
fn panic_to_error(payload: Box<dyn Any + Send>) -> napi::Error {
  let msg = if let Some(s) = payload.downcast_ref::<String>() {
    s.clone()
  } else if let Some(s) = payload.downcast_ref::<&str>() {
    (*s).to_string()
  } else {
    "xlsx-reader panicked".to_string()
  };
  napi::Error::from_reason(format!("xlsx-reader panic: {msg}"))
}

#[napi(object)]
pub struct SheetToCsvOptions {
  pub spreadsheet_worksheet_index: Option<u32>,
  pub spreadsheet_header_line: Option<u32>,
  pub spreadsheet_start_col: Option<u32>,
}

pub struct SheetToCsvTask {
  source: String,
  destination: String,
  options: convert::Options,
}

impl Task for SheetToCsvTask {
  type Output = u32;
  type JsValue = u32;

  fn compute(&mut self) -> Result<Self::Output> {
    let (source, destination, options) = (&self.source, &self.destination, &self.options);
    catch_unwind(AssertUnwindSafe(|| {
      convert::sheet_to_csv(source, destination, options)
    }))
    .map_err(panic_to_error)?
    .map_err(napi::Error::from_reason)
  }

  fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
    Ok(output)
  }
}

/// Converts a worksheet of a xlsx, xls or ods file to a CSV file, resolves with the number of written lines.
#[napi(ts_return_type = "Promise<number>")]
pub fn sheet_to_csv(
  source: String,
  destination: String,
  options: Option<SheetToCsvOptions>,
) -> AsyncTask<SheetToCsvTask> {
  let options = options.unwrap_or(SheetToCsvOptions {
    spreadsheet_worksheet_index: None,
    spreadsheet_header_line: None,
    spreadsheet_start_col: None,
  });
  AsyncTask::new(SheetToCsvTask {
    source,
    destination,
    options: convert::Options {
      worksheet_index: options.spreadsheet_worksheet_index.unwrap_or(1).max(1) as usize,
      header_line: options.spreadsheet_header_line,
      start_col: options.spreadsheet_start_col,
    },
  })
}
