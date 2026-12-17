// Selected parts of a PayPal order, keyed by path segment; true selects the whole part
type Selection = Map<string, Selection | true>;

// Paths are validated at start-up (options.ts): no __proto__, constructor or prototype segments
export function selectionOf(paths: string[]): Selection {
  const root: Selection = new Map();
  for (const path of paths) {
    const segments = path.split('.');
    const last = segments.pop() ?? '';
    let node: Selection | true = root;
    for (const segment of segments) {
      if (node === true) {
        break;
      }
      const child: Selection | true = node.get(segment) ?? new Map();
      node.set(segment, child);
      node = child;
    }
    if (node !== true) {
      node.set(last, true);
    }
  }
  return root;
}

// A segment that meets an array applies to each element; positions are kept so elements stay distinguishable
export function pickedOf(value: unknown, selection: Selection | true): unknown {
  if (selection === true) {
    return value;
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => pickedOf(item, selection));
    return items.some((item) => item !== undefined) ? items.map((item) => item ?? {}) : undefined;
  }
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  // Own fields only: a path never reaches into the prototype
  const fields = new Map(Object.entries(value));
  const entries = [...selection].flatMap(([key, child]) => {
    const picked = fields.has(key) ? pickedOf(fields.get(key), child) : undefined;
    return picked === undefined ? [] : [[key, picked] as const];
  });
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}
