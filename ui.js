// Små byggstenar för gränssnittet. All text sätts som text, aldrig som HTML.
const PATHS = {
  list: 'M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14ZM21 21l-5-5',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  plus: 'M12 5v14M5 12h14',
  undo: 'M8 5 3 10l5 5M3 10h11a6 6 0 0 1 0 12h-3',
  points: 'M10 6h11M10 12h11M10 18h11M4 4v4M3 12h2M3 18h2',
  record: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z',
  stop: 'M6 6h12v12H6z',
  star: 'm12 3 2.8 5.8 6.2.9-4.5 4.4 1 6.3L12 17.4l-5.5 3 1-6.3L3 9.7l6.2-.9z',
  locate: 'M21 3 3 10.5l7.5 3L13.5 21z',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5',
  pencil: 'M4 20h4L19 9l-4-4L4 16zM13 7l4 4',
  share: 'M12 15V3M8 7l4-4 4 4M5 12v8h14v-8',
  map: 'M9 4 3 6.5v13L9 17l6 3 6-2.5v-13L15 7zM9 4v13M15 7v13',
  expand: 'M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7',
  close: 'M6 6l12 12M18 6 6 18',
  check: 'm5 12 5 5L20 7',
  swap: 'M8 4v16M4 8l4-4 4 4M16 20V4M12 16l4 4 4-4',
  grip: 'M4 9h16M4 15h16',
  route: 'M6 16a3 3 0 1 0 0 6 3 3 0 0 0 0-6ZM18 2a3 3 0 1 0 0 6 3 3 0 0 0 0-6ZM9 19h6a4 4 0 0 0 0-8H9a4 4 0 0 1 0-8h6',
  flag: 'M5 21V4h13l-3 4 3 4H5',
  clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM12 7v5l3 2',
  speed: 'M4 18a9 9 0 1 1 16 0M12 14l4-5',
  right: 'm9 5 7 7-7 7',
};

export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'i');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', PATHS[name]);
  if (name === 'more') path.setAttribute('stroke-width', 3.5);
  svg.append(path);
  return svg;
}

/** h('button.act', { onclick }, 'Text') */
export function h(spec, props, ...children) {
  const [tag, ...classes] = spec.split('.');
  const el = document.createElement(tag || 'div');
  if (classes.length) el.className = classes.join(' ');
  if (tag === 'button') el.type = 'button';
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null) continue;
    if (k in el) el[k] = v; else el.setAttribute(k, v);
  }
  el.append(...children.flat().filter(c => c != null && c !== false));
  return el;
}

export const action = (name, label, onclick, { cls = '', disabled = false } = {}) =>
  h(`button.act${cls}`, { onclick, disabled }, icon(name), label);
export const stat = (value, label) => h('div', null, h('b.num', null, value), h('span', null, label));

/** Ark som glider upp underifrån. render(body, dialog) anropas igen med dialog.refresh() */
export function sheet({ title, left, right = 'Stäng', tall = false, render, onclose }) {
  const body = h('div.body');
  const dialog = h(`dialog.sheet${tall ? '.tall' : ''}`, { 'aria-label': title });
  const leftSlot = h('div.row');
  dialog.append(h('div.head', null, leftSlot, h('h2', null, title),
    h('button.link', { onclick: () => dialog.close() }, right)), body);
  dialog.refresh = () => {
    leftSlot.replaceChildren(...(left?.(dialog) ?? []));
    render(body, dialog);
  };
  dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close(); });
  dialog.addEventListener('close', () => { dialog.remove(); onclose?.(); });
  document.body.append(dialog);
  dialog.refresh();
  dialog.showModal();
  return dialog;
}

/** Fråga med knappar. Ger knappens värde (eller texten om input används), annars null. */
export function ask({ title, text, input, ok, danger = false, cancel = 'Avbryt', maxLength = 80 }) {
  return new Promise(resolve => {
    let answer = null;
    const field = input == null ? null : h('input', { value: input, 'aria-label': title, maxLength: Math.max(maxLength, input.length), enterKeyHint: 'done' });
    const form = h('form', { onsubmit: e => { e.preventDefault(); answer = field ? field.value.trim() || null : true; dialog.close(); } },
      field,
      h(`button.btn.${danger ? 'red' : 'primary'}`, { type: 'submit' }, ok),
      h('button.btn', { onclick: () => dialog.close() }, cancel));
    const dialog = h('dialog.ask', null, h('h2', null, title), text && h('p', null, text), form);
    dialog.addEventListener('close', () => { dialog.remove(); resolve(answer); });
    document.body.append(dialog);
    dialog.showModal();
    field?.select();
  });
}

let toastTimer;
export function toast(text) {
  const el = document.getElementById('toast');
  el.textContent = text;
  el.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('on'), 3000);
}
