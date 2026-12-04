type NormalizeOptions = {
  spreadsheetWorksheetIndex?: number;
  spreadsheetHeaderLine?: number;
  spreadsheetStartCol?: number;
}

// converts a worksheet of a xlsx, xls or ods file to a CSV file, resolves with the number of lines
// the native module reads only the requested worksheet, streaming it for xlsx (see xlsx-reader/)
export const sheetToCsv = async (source: string, destination: string, normalizeOptions: NormalizeOptions = {}): Promise<number> => {
  const { sheetToCsv } = await import('../../../../xlsx-reader/index.js')
  return sheetToCsv(source, destination, normalizeOptions)
}
