declare module 'core-js-pure/actual/json/parse.js' {
  export default function parse(
    text: string,
    reviver: (key: string, value: unknown, context?: { source?: string }) => unknown,
  ): unknown;
}

declare module 'core-js-pure/actual/json/raw-json.js' {
  export default function rawJSON(source: string): object;
}

declare module 'core-js-pure/actual/json/stringify.js' {
  export default function stringify(
    value: object, replacer: null, space: number,
  ): string;
}
