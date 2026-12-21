// numbers above 2^53 are rounded to multiples of 2, then 4, then 8: consecutive values would be merged
// with this step they stay exact until the dataset is 22 years old, and fit the padding for bulks up to 25000 lines
const step = 8

// hundredths of a second since the creation of the dataset, followed by the rank of the line
export const timestamp3Indice = (elapsed: number, rank: number, padSize: number) =>
  Number(Math.floor(elapsed / 10) + String(rank * step).padStart(padSize, '0'))
