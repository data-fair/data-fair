// The CSV output reproduces the conversion it replaces, so that datasets are parsed identically:
// xlsx files used to go through ExcelJS (ISO dates, hyperlink targets), the other formats
// through SheetJS ("YYYY-MM-DD HH:mm:ss" dates, hyperlink texts).
use calamine::{
  open_workbook_auto_from_rs, Data, DataRef, ExcelDateTime, Ods, Reader, Sheets, Xlsx,
};
use chrono::{DateTime, NaiveDate, NaiveDateTime};
use quick_xml::events::Event;
use quick_xml::{Reader as XmlReader, Writer as XmlWriter};
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufReader, BufWriter, Cursor, Read, Write};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

pub struct Options {
  pub worksheet_index: usize,
  pub header_line: Option<u32>,
  pub start_col: Option<u32>,
}

const MILLIS_PER_DAY: i64 = 86_400_000;
// date columns are typed from the first rows only
const DETECT_ROWS: u32 = 10000;

#[derive(Clone)]
enum Val {
  Empty,
  Text(String),
  Float(f64),
  Int(i64),
  Bool(bool),
  // milliseconds since the unix epoch, UTC
  Date(i64),
  Error(String),
  // a cell of a merged area whose top left cell is empty: written empty, but keeps its row and column
  MergedEmpty,
}

impl Val {
  fn is_empty(&self) -> bool {
    matches!(self, Val::Empty)
  }
}

// same as ExcelJS's excelToDate: a linear count of days from 1899-12-30
fn excel_date_millis(dt: &ExcelDateTime) -> i64 {
  let linear = ((dt.as_f64() - 25569.0) * MILLIS_PER_DAY as f64).round() as i64;
  match dt.as_datetime() {
    // only a 1904 date system workbook is shifted by years from the linear count
    Some(d) if (d.and_utc().timestamp_millis() - linear).abs() > 1000 * MILLIS_PER_DAY => {
      d.and_utc().timestamp_millis()
    }
    _ => linear,
  }
}

fn iso_date_millis(s: &str) -> Option<i64> {
  if let Ok(d) = DateTime::parse_from_rfc3339(s) {
    return Some(d.timestamp_millis());
  }
  for fmt in ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%dT%H:%M:%S"] {
    if let Ok(d) = NaiveDateTime::parse_from_str(s, fmt) {
      return Some(d.and_utc().timestamp_millis());
    }
  }
  NaiveDate::parse_from_str(s, "%Y-%m-%d")
    .ok()
    .map(|d| d.and_hms_opt(0, 0, 0).unwrap().and_utc().timestamp_millis())
}

// some exports start their first text with a byte order mark
fn text(s: &str) -> Val {
  Val::Text(s.strip_prefix('\u{feff}').unwrap_or(s).to_string())
}

fn from_data_ref(v: &DataRef) -> Val {
  match v {
    DataRef::Empty => Val::Empty,
    DataRef::Int(i) => Val::Int(*i),
    DataRef::Float(f) => Val::Float(*f),
    DataRef::String(s) => text(s),
    DataRef::SharedString(s) => text(s),
    DataRef::Bool(b) => Val::Bool(*b),
    DataRef::DateTime(dt) => Val::Date(excel_date_millis(dt)),
    DataRef::DateTimeIso(s) => iso_date_millis(s)
      .map(Val::Date)
      .unwrap_or_else(|| Val::Text(s.clone())),
    DataRef::DurationIso(s) => Val::Text(s.clone()),
    DataRef::Error(e) => Val::Error(e.to_string()),
  }
}

fn from_data(v: &Data) -> Val {
  match v {
    Data::Empty => Val::Empty,
    Data::Int(i) => Val::Int(*i),
    Data::Float(f) => Val::Float(*f),
    Data::String(s) => text(s),
    Data::Bool(b) => Val::Bool(*b),
    Data::DateTime(dt) => Val::Date(excel_date_millis(dt)),
    Data::DateTimeIso(s) => iso_date_millis(s)
      .map(Val::Date)
      .unwrap_or_else(|| Val::Text(s.clone())),
    Data::DurationIso(s) => Val::Text(s.clone()),
    Data::Error(e) => Val::Error(e.to_string()),
  }
}

fn is_midnight(millis: i64) -> bool {
  millis.rem_euclid(MILLIS_PER_DAY) == 0
}

#[derive(Clone, Copy)]
enum DateFormat {
  Date,
  ExcelJsDateTime,
  SheetJsDateTime,
}

fn format_val(v: &Val, date_format: DateFormat) -> String {
  match v {
    Val::Empty | Val::MergedEmpty => String::new(),
    Val::Text(s) | Val::Error(s) => s.clone(),
    Val::Float(f) => ryu_js::Buffer::new().format(*f).to_string(),
    Val::Int(i) => i.to_string(),
    // csv-stringify's default cast of booleans
    Val::Bool(b) => {
      if *b {
        "1".to_string()
      } else {
        String::new()
      }
    }
    Val::Date(millis) => {
      let Some(d) = DateTime::from_timestamp_millis(*millis) else {
        return String::new();
      };
      match date_format {
        DateFormat::Date => d.format("%Y-%m-%d").to_string(),
        DateFormat::ExcelJsDateTime => d.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string(),
        DateFormat::SheetJsDateTime => d.format("%Y-%m-%d %H:%M:%S").to_string(),
      }
    }
  }
}

type CsvWriter = csv::Writer<BufWriter<File>>;

fn csv_writer(destination: &str) -> Result<CsvWriter, String> {
  let file = File::create(destination).map_err(|e| e.to_string())?;
  Ok(
    csv::WriterBuilder::new()
      .flexible(true)
      .from_writer(BufWriter::new(file)),
  )
}

pub fn sheet_to_csv(source: &str, destination: &str, options: &Options) -> Result<u32, String> {
  let file = File::open(source).map_err(|e| e.to_string())?;
  match Xlsx::new(BufReader::new(file)) {
    Ok(workbook) => xlsx_to_csv(workbook, source, destination, options),
    Err(_) => other_to_csv(source, destination, options),
  }
}

// hyperlink targets by cell, as ExcelJS returned the target instead of the text
struct Hyperlinks {
  cells: HashMap<(u32, u32), String>,
  ranges: Vec<(calamine::Dimensions, String)>,
}

impl Hyperlinks {
  fn get(&self, row: u32, col: u32) -> Option<&String> {
    self.cells.get(&(row, col)).or_else(|| {
      self
        .ranges
        .iter()
        .find(|(range, _)| range.contains(row, col))
        .map(|(_, target)| target)
    })
  }
}

fn load_hyperlinks(workbook: &mut Xlsx<BufReader<File>>, name: &str) -> Hyperlinks {
  let mut hyperlinks = Hyperlinks {
    cells: HashMap::new(),
    ranges: Vec::new(),
  };
  for h in workbook.hyperlinks_by_sheet_name(name).unwrap_or_default() {
    // calamine keeps the part after # of an external link apart, ExcelJS returned the whole link
    let target = match (&h.target, &h.location) {
      (Some(target), Some(location)) => format!("{target}#{location}"),
      (Some(target), None) => target.clone(),
      // a link inside the workbook keeps its cell text
      (None, _) => continue,
    };
    let (start, end) = (h.range.start, h.range.end);
    if (end.0 - start.0 + 1) as u64 * (end.1 - start.1 + 1) as u64 <= 10_000 {
      for row in start.0..=end.0 {
        for col in start.1..=end.1 {
          hyperlinks.cells.insert((row, col), target.clone());
        }
      }
    } else {
      hyperlinks.ranges.push((h.range, target));
    }
  }
  hyperlinks
}

// streams the rows of a xlsx sheet, f returns false to stop reading
fn each_xlsx_row<F: FnMut(u32, &[Val]) -> bool>(
  source: &str,
  options: &Options,
  mut f: F,
) -> Result<(), String> {
  let file = File::open(source).map_err(|e| e.to_string())?;
  let mut workbook = Xlsx::new(BufReader::new(file)).map_err(|e| e.to_string())?;
  let name = workbook
    .sheet_names()
    .get(options.worksheet_index - 1)
    .cloned()
    .ok_or_else(|| {
      format!(
        "The sheet {} of the workbook in the file does not exist.",
        options.worksheet_index
      )
    })?;
  let hyperlinks = load_hyperlinks(&mut workbook, &name);
  let mut merges = Merges::new(
    workbook
      .merge_cells_by_sheet_name(&name)
      .unwrap_or_default(),
  );
  let mut reader = workbook
    .worksheet_cells_reader(&name)
    .map_err(|e| e.to_string())?;
  let mut current: Option<u32> = None;
  let mut cells: Vec<Val> = Vec::new();
  loop {
    let cell = reader.next_cell().map_err(|e| e.to_string())?;
    let row = cell.as_ref().map(|c| c.get_position().0);
    if row != current {
      // rows only covered by merged cells are absent from the sheet's cells
      let first = current.map(|r| r + 1).unwrap_or(0);
      let last = row.unwrap_or(merges.last_row().max(current.unwrap_or(0)) + 1);
      for r in current.into_iter().chain(merges.rows_between(first, last)) {
        if Some(r) != current {
          cells.clear();
        }
        merges.fill(r, &mut cells);
        while cells.last().map(Val::is_empty).unwrap_or(false) {
          cells.pop();
        }
        if !cells.is_empty() && !f(r, &cells) {
          return Ok(());
        }
      }
      cells.clear();
    }
    let Some(cell) = cell else { return Ok(()) };
    let (row, col) = cell.get_position();
    current = Some(row);
    let mut val = from_data_ref(cell.get_value());
    if !val.is_empty() {
      if let Some(target) = hyperlinks.get(row, col) {
        val = Val::Text(target.clone());
      }
    }
    merges.set_master(row, col, &val);
    let col = col as usize;
    if cells.len() <= col {
      cells.resize(col + 1, Val::Empty);
    }
    cells[col] = val;
  }
}

// ExcelJS gave every cell of a merged area the value of its top left cell
struct Merges {
  areas: Vec<calamine::Dimensions>,
  masters: HashMap<(u32, u32), Val>,
  by_row: HashMap<u32, Vec<usize>>,
  rows: Vec<u32>,
}

impl Merges {
  fn new(areas: Vec<calamine::Dimensions>) -> Self {
    let mut by_row: HashMap<u32, Vec<usize>> = HashMap::new();
    for (i, area) in areas.iter().enumerate() {
      for r in area.start.0..=area.end.0 {
        by_row.entry(r).or_default().push(i);
      }
    }
    let mut rows: Vec<u32> = by_row.keys().copied().collect();
    rows.sort_unstable();
    Merges {
      areas,
      masters: HashMap::new(),
      by_row,
      rows,
    }
  }

  fn last_row(&self) -> u32 {
    self.rows.last().copied().unwrap_or(0)
  }

  fn rows_between(&self, first: u32, last: u32) -> Vec<u32> {
    let from = self.rows.partition_point(|r| *r < first);
    let to = self.rows.partition_point(|r| *r < last);
    self.rows[from..to].to_vec()
  }

  fn set_master(&mut self, row: u32, col: u32, val: &Val) {
    if val.is_empty() {
      return;
    }
    if let Some(areas) = self.by_row.get(&row) {
      if areas.iter().any(|i| self.areas[*i].start == (row, col)) {
        self.masters.insert((row, col), val.clone());
      }
    }
  }

  fn fill(&self, row: u32, cells: &mut Vec<Val>) {
    let Some(areas) = self.by_row.get(&row) else {
      return;
    };
    for i in areas {
      let area = &self.areas[*i];
      let master = self.masters.get(&area.start);
      let end = area.end.1 as usize;
      if cells.len() <= end {
        cells.resize(end + 1, Val::Empty);
      }
      for col in area.start.1 as usize..=end {
        match master {
          Some(master) => cells[col] = master.clone(),
          None if (row, col as u32) != area.start => cells[col] = Val::MergedEmpty,
          None => {}
        }
      }
    }
  }
}

fn xlsx_to_csv(
  _workbook: Xlsx<BufReader<File>>,
  source: &str,
  destination: &str,
  options: &Options,
) -> Result<u32, String> {
  // first pass on the first rows: header row, empty starting columns, date columns
  let mut header_row: Option<u32> = None;
  let mut ignored_cols = options
    .start_col
    .map(|c| c.saturating_sub(1) as usize)
    .unwrap_or(0);
  let mut simple_date: HashMap<usize, bool> = HashMap::new();
  each_xlsx_row(source, options, |row, cells| {
    if row + 1 >= DETECT_ROWS {
      return false;
    }
    if let Some(header_line) = options.header_line {
      if row + 1 < header_line {
        return true;
      }
    }
    if header_row.is_none() {
      header_row = Some(row);
      if options.start_col.is_none() {
        ignored_cols = cells.iter().take_while(|c| c.is_empty()).count();
      }
      return true;
    }
    for (i, cell) in cells.iter().enumerate() {
      if let Val::Date(millis) = cell {
        if simple_date.get(&i) != Some(&false) {
          simple_date.insert(i, is_midnight(*millis));
        }
      }
    }
    true
  })?;
  let mut writer = csv_writer(destination)?;
  let Some(header_row) = header_row else {
    writer.flush().map_err(|e| e.to_string())?;
    return Ok(0);
  };
  let mut count = 0u32;
  let mut write_error: Option<String> = None;
  each_xlsx_row(source, options, |row, cells| {
    if row < header_row {
      return true;
    }
    let fields = cells
      .iter()
      .enumerate()
      .skip(ignored_cols)
      .map(|(i, cell)| {
        let date_format = if row > header_row && simple_date.get(&i) == Some(&true) {
          DateFormat::Date
        } else {
          DateFormat::ExcelJsDateTime
        };
        format_val(cell, date_format)
      });
    if let Err(e) = writer.write_record(fields) {
      write_error = Some(e.to_string());
      return false;
    }
    count += 1;
    true
  })?;
  if let Some(e) = write_error {
    return Err(e);
  }
  writer.flush().map_err(|e| e.to_string())?;
  Ok(count)
}

// calamine 0.38 refuses any text between the cells of a row, so an ods with indented XML (as
// SheetJS writes them) fails: drop the white space between elements, except inside text:* content.
// Fixed upstream in 0.39 (tafia/calamine#744), whose stricter zip check refuses some xlsx (tafia/calamine#844)
fn strip_ods_indentation(bytes: &[u8]) -> Option<Vec<u8>> {
  let mut archive = ZipArchive::new(Cursor::new(bytes)).ok()?;
  archive.index_for_name("content.xml")?;
  let mut out = ZipWriter::new(Cursor::new(Vec::new()));
  for i in 0..archive.len() {
    let mut entry = archive.by_index(i).ok()?;
    let name = entry.name().ok()?.to_string();
    let mut data = Vec::new();
    entry.read_to_end(&mut data).ok()?;
    if name == "content.xml" {
      data = strip_xml_indentation(&data)?;
    }
    out
      .start_file(
        name,
        SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
      )
      .ok()?;
    out.write_all(&data).ok()?;
  }
  Some(out.finish().ok()?.into_inner())
}

fn strip_xml_indentation(xml: &[u8]) -> Option<Vec<u8>> {
  let mut reader = XmlReader::from_reader(xml);
  reader.config_mut().trim_text(false);
  let mut writer = XmlWriter::new(Vec::with_capacity(xml.len()));
  let mut text_depth = 0usize;
  loop {
    match reader.read_event().ok()? {
      Event::Eof => break,
      Event::Start(e) => {
        if e.name().as_ref().starts_with("text:") {
          text_depth += 1;
        }
        writer.write_event(Event::Start(e)).ok()?;
      }
      Event::End(e) => {
        if e.name().as_ref().starts_with("text:") {
          text_depth = text_depth.saturating_sub(1);
        }
        writer.write_event(Event::End(e)).ok()?;
      }
      Event::Text(t) if text_depth == 0 && t.trim_ascii().is_empty() => {}
      e => writer.write_event(e).ok()?,
    }
  }
  Some(writer.into_inner())
}

fn other_to_csv(source: &str, destination: &str, options: &Options) -> Result<u32, String> {
  // these formats are not streamed by calamine, the sheet is read whole as SheetJS did
  let mut bytes = Vec::new();
  File::open(source)
    .and_then(|mut f| f.read_to_end(&mut bytes))
    .map_err(|e| e.to_string())?;
  let cursor = Cursor::new(bytes);
  let mut workbook = match open_workbook_auto_from_rs(cursor.clone()) {
    Ok(workbook) => workbook,
    Err(e) => strip_ods_indentation(cursor.get_ref())
      .and_then(|stripped| Ods::new(Cursor::new(stripped)).ok())
      .map(Sheets::Ods)
      .ok_or_else(|| e.to_string())?,
  };
  let no_table = || {
    format!(
      "The sheet {} of the workbook in the file does not contain a table.",
      options.worksheet_index
    )
  };
  let range = workbook
    .worksheet_range_at(options.worksheet_index - 1)
    .ok_or_else(no_table)?
    .map_err(|e| e.to_string())?;
  let Some((range_row, range_col)) = range.start() else {
    return Err(no_table());
  };
  let (end_row, _) = range.end().unwrap_or((range_row, range_col));
  // explicit options make the extracted area start at their position, column A by default
  let (origin_row, origin_col) = if options.header_line.is_some() || options.start_col.is_some() {
    (
      options.header_line.unwrap_or(1).saturating_sub(1),
      options.start_col.unwrap_or(1).saturating_sub(1),
    )
  } else {
    (range_row, range_col)
  };
  if end_row < origin_row + 1 {
    return Err(no_table());
  }
  let row_vals = |cells: &[Data]| -> Vec<Val> {
    let mut vals: Vec<Val> = (origin_col..range_col).map(|_| Val::Empty).collect();
    vals.extend(
      cells
        .iter()
        .skip(origin_col.saturating_sub(range_col) as usize)
        .map(from_data),
    );
    while vals
      .last()
      .map(|v| v.is_empty() || matches!(v, Val::Text(s) if s.is_empty()))
      .unwrap_or(false)
    {
      vals.pop();
    }
    vals
  };
  let rows: Vec<Vec<Val>> = range
    .rows()
    .enumerate()
    .filter(|(i, _)| range_row + *i as u32 >= origin_row)
    .map(|(_, cells)| row_vals(cells))
    .collect();
  let mut has_time: HashMap<usize, bool> = HashMap::new();
  for vals in rows.iter().take(DETECT_ROWS as usize) {
    for (i, v) in vals.iter().enumerate() {
      if let Val::Date(millis) = v {
        if !is_midnight(*millis) {
          has_time.insert(i, true);
        }
      }
    }
  }
  let mut writer = csv_writer(destination)?;
  let mut count = 0u32;
  for vals in rows.iter().filter(|vals| !vals.is_empty()) {
    let fields = vals.iter().enumerate().map(|(i, v)| {
      let date_format = if has_time.get(&i) == Some(&true) {
        DateFormat::SheetJsDateTime
      } else {
        DateFormat::Date
      };
      format_val(v, date_format)
    });
    writer.write_record(fields).map_err(|e| e.to_string())?;
    count += 1;
  }
  writer.flush().map_err(|e| e.to_string())?;
  Ok(count)
}
