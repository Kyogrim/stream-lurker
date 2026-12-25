// The order of the Multi-Lurk cells.
//
// It lives in each cell's CSS `order`, never in the DOM: taking a cell out of
// the document and putting it back reloads its <webview> (insertBefore and
// moveBefore both do), so every move used to rebuffer the stream. Anything
// that needs the cells as the user arranged them goes through orderedCells.

// Cells by `order`, stable. A new cell has none yet and goes last.
export function orderedCells(cells) {
  const at = c => (c.style.order ? Number(c.style.order) : Infinity);
  return Array.from(cells).sort((a, b) => (at(a) === at(b) ? 0 : at(a) - at(b)));
}

// `cells` with `cell` moved one visible place back (step -1) or on (step 1),
// or null when there is nothing to swap with. Hidden neighbours are stepped
// over: trading places with one changed nothing on screen.
export function movedOrder(cells, cell, step, isHidden) {
  const from = cells.indexOf(cell);
  let to = from + step;
  while (cells[to] && isHidden(cells[to])) to += step;
  if (from < 0 || !cells[to]) return null;
  const rest = cells.filter(c => c !== cell);
  rest.splice(to, 0, cell);
  return rest;
}
