export interface PinFormulaPreset {
  id: string;
  labelKey: string;
  expression: string;
}

export const PIN_OUTLINE_FORMULA_PRESETS: readonly PinFormulaPreset[] = [
  { id: 'arch', labelKey: 'extra.pinOutline.preset.arch', expression: '8 * sin(pi * t)' },
  { id: 'inwardArch', labelKey: 'extra.pinOutline.preset.inwardArch', expression: '-8 * sin(pi * t)' },
  { id: 'parabola', labelKey: 'extra.pinOutline.preset.parabola', expression: '32 * t * (1 - t)' },
  { id: 'wave', labelKey: 'extra.pinOutline.preset.wave', expression: '4 * sin(2 * pi * t)' },
  {
    id: 'semicircle',
    labelKey: 'extra.pinOutline.preset.semicircle',
    expression: '0.5 * L * sqrt(max(0, 1 - (2 * t - 1)^2))'
  }
];

export const DEFAULT_PIN_FORMULA = PIN_OUTLINE_FORMULA_PRESETS[0].expression;

type Token =
  | { kind: 'number'; value: number }
  | { kind: 'ident'; name: string }
  | { kind: 'op'; op: '+' | '-' | '*' | '/' | '^' }
  | { kind: 'lparen' }
  | { kind: 'rparen' }
  | { kind: 'comma' };

type ExprNode =
  | { kind: 'number'; value: number }
  | { kind: 'var'; name: 't' | 'L' }
  | { kind: 'unary'; op: '+' | '-'; arg: ExprNode }
  | { kind: 'binary'; op: '+' | '-' | '*' | '/' | '^'; left: ExprNode; right: ExprNode }
  | { kind: 'call'; fn: string; args: ExprNode[] };

const CONSTANTS: Record<string, number> = {
  pi: Math.PI,
  e: Math.E,
  tau: Math.PI * 2
};

interface MathFnDef {
  minArgs: number;
  maxArgs: number;
  invoke(args: number[]): number;
}

const FUNCTIONS: Record<string, MathFnDef> = {
  sin: { minArgs: 1, maxArgs: 1, invoke: ([x]) => Math.sin(x) },
  cos: { minArgs: 1, maxArgs: 1, invoke: ([x]) => Math.cos(x) },
  tan: { minArgs: 1, maxArgs: 1, invoke: ([x]) => Math.tan(x) },
  asin: { minArgs: 1, maxArgs: 1, invoke: ([x]) => Math.asin(x) },
  acos: { minArgs: 1, maxArgs: 1, invoke: ([x]) => Math.acos(x) },
  atan: { minArgs: 1, maxArgs: 1, invoke: ([x]) => Math.atan(x) },
  sinh: { minArgs: 1, maxArgs: 1, invoke: ([x]) => Math.sinh(x) },
  cosh: { minArgs: 1, maxArgs: 1, invoke: ([x]) => Math.cosh(x) },
  tanh: { minArgs: 1, maxArgs: 1, invoke: ([x]) => Math.tanh(x) },
  abs: { minArgs: 1, maxArgs: 1, invoke: ([x]) => Math.abs(x) },
  sqrt: { minArgs: 1, maxArgs: 1, invoke: ([x]) => Math.sqrt(x) },
  cbrt: { minArgs: 1, maxArgs: 1, invoke: ([x]) => Math.cbrt(x) },
  pow: { minArgs: 2, maxArgs: 2, invoke: ([a, b]) => a ** b },
  exp: { minArgs: 1, maxArgs: 1, invoke: ([x]) => Math.exp(x) },
  ln: { minArgs: 1, maxArgs: 1, invoke: ([x]) => Math.log(x) },
  log: {
    minArgs: 1,
    maxArgs: 2,
    invoke: args => (args.length === 2 ? Math.log(args[0]) / Math.log(args[1]) : Math.log10(args[0]))
  },
  min: { minArgs: 2, maxArgs: 8, invoke: args => Math.min(...args) },
  max: { minArgs: 2, maxArgs: 8, invoke: args => Math.max(...args) },
  floor: { minArgs: 1, maxArgs: 1, invoke: ([x]) => Math.floor(x) },
  ceil: { minArgs: 1, maxArgs: 1, invoke: ([x]) => Math.ceil(x) },
  round: { minArgs: 1, maxArgs: 1, invoke: ([x]) => Math.round(x) },
  sign: { minArgs: 1, maxArgs: 1, invoke: ([x]) => Math.sign(x) },
  clamp: { minArgs: 3, maxArgs: 3, invoke: ([x, lo, hi]) => Math.max(lo, Math.min(hi, x)) }
};

const MAX_EXPRESSION_LENGTH = 256;
const MAX_PARSE_DEPTH = 32;

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;

  while (index < source.length) {
    const ch = source[index];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      index += 1;
      continue;
    }

    if ((ch >= '0' && ch <= '9') || ch === '.') {
      let end = index;
      let sawDot = false;
      while (end < source.length) {
        const c = source[end];
        if (c >= '0' && c <= '9') {
          end += 1;
        } else if (c === '.' && !sawDot) {
          sawDot = true;
          end += 1;
        } else {
          break;
        }
      }
      if (end < source.length && (source[end] === 'e' || source[end] === 'E')) {
        let expEnd = end + 1;
        if (expEnd < source.length && (source[expEnd] === '+' || source[expEnd] === '-')) expEnd += 1;
        let hasDigits = false;
        while (expEnd < source.length && source[expEnd] >= '0' && source[expEnd] <= '9') {
          hasDigits = true;
          expEnd += 1;
        }
        if (hasDigits) end = expEnd;
      }
      const raw = source.slice(index, end);
      const value = Number(raw);
      if (!Number.isFinite(value) || raw === '.') {
        throw new Error(`Invalid number "${raw}"`);
      }
      tokens.push({ kind: 'number', value });
      index = end;
      continue;
    }

    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_') {
      let end = index + 1;
      while (
        end < source.length &&
        ((source[end] >= 'a' && source[end] <= 'z') ||
          (source[end] >= 'A' && source[end] <= 'Z') ||
          (source[end] >= '0' && source[end] <= '9') ||
          source[end] === '_')
      ) {
        end += 1;
      }
      tokens.push({ kind: 'ident', name: source.slice(index, end) });
      index = end;
      continue;
    }

    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '^') {
      tokens.push({ kind: 'op', op: ch });
      index += 1;
      continue;
    }
    if (ch === '(') {
      tokens.push({ kind: 'lparen' });
      index += 1;
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen' });
      index += 1;
      continue;
    }
    if (ch === ',') {
      tokens.push({ kind: 'comma' });
      index += 1;
      continue;
    }

    throw new Error(`Unexpected character "${ch}"`);
  }

  return tokens;
}

class Parser {
  private pos = 0;

  constructor(private readonly tokens: readonly Token[]) {}

  parse(): ExprNode {
    const node = this.parseAddSub(0);
    if (this.pos < this.tokens.length) {
      throw new Error('Unexpected trailing tokens');
    }
    return node;
  }

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private consume(): Token {
    return this.tokens[this.pos++];
  }

  private checkDepth(depth: number): void {
    if (depth > MAX_PARSE_DEPTH) {
      throw new Error('Expression nesting is too deep');
    }
  }

  private parseAddSub(depth: number): ExprNode {
    this.checkDepth(depth);
    let left = this.parseMulDiv(depth + 1);
    while (true) {
      const tok = this.peek();
      if (tok?.kind === 'op' && (tok.op === '+' || tok.op === '-')) {
        this.consume();
        const right = this.parseMulDiv(depth + 1);
        left = { kind: 'binary', op: tok.op, left, right };
      } else {
        break;
      }
    }
    return left;
  }

  private parseMulDiv(depth: number): ExprNode {
    this.checkDepth(depth);
    let left = this.parseUnary(depth + 1);
    while (true) {
      const tok = this.peek();
      if (tok?.kind === 'op' && (tok.op === '*' || tok.op === '/')) {
        this.consume();
        const right = this.parseUnary(depth + 1);
        left = { kind: 'binary', op: tok.op, left, right };
      } else {
        break;
      }
    }
    return left;
  }

  private parseUnary(depth: number): ExprNode {
    this.checkDepth(depth);
    const tok = this.peek();
    if (tok?.kind === 'op' && (tok.op === '+' || tok.op === '-')) {
      this.consume();
      const arg = this.parseUnary(depth + 1);
      return { kind: 'unary', op: tok.op, arg };
    }
    return this.parsePower(depth + 1);
  }

  private parsePower(depth: number): ExprNode {
    this.checkDepth(depth);
    const base = this.parsePrimary(depth + 1);
    const tok = this.peek();
    if (tok?.kind === 'op' && tok.op === '^') {
      this.consume();
      const exponent = this.parseUnary(depth + 1);
      return { kind: 'binary', op: '^', left: base, right: exponent };
    }
    return base;
  }

  private parsePrimary(depth: number): ExprNode {
    this.checkDepth(depth);
    const tok = this.peek();
    if (!tok) {
      throw new Error('Unexpected end of expression');
    }

    if (tok.kind === 'number') {
      this.consume();
      return { kind: 'number', value: tok.value };
    }

    if (tok.kind === 'lparen') {
      this.consume();
      const inner = this.parseAddSub(depth + 1);
      const close = this.peek();
      if (close?.kind !== 'rparen') {
        throw new Error('Missing closing parenthesis');
      }
      this.consume();
      return inner;
    }

    if (tok.kind === 'ident') {
      this.consume();
      const lower = tok.name.toLowerCase();

      if (this.peek()?.kind === 'lparen') {
        const fnDef = FUNCTIONS[lower];
        if (!fnDef) {
          throw new Error(`Unknown function "${tok.name}"`);
        }
        this.consume(); // '('
        const args: ExprNode[] = [];
        if (this.peek()?.kind !== 'rparen') {
          while (true) {
            args.push(this.parseAddSub(depth + 1));
            if (this.peek()?.kind === 'comma') {
              this.consume();
              continue;
            }
            break;
          }
        }
        if (this.peek()?.kind !== 'rparen') {
          throw new Error(`Missing closing parenthesis for "${tok.name}"`);
        }
        this.consume();
        if (args.length < fnDef.minArgs || args.length > fnDef.maxArgs) {
          throw new Error(`Function "${tok.name}" expects ${fnDef.minArgs}${fnDef.maxArgs > fnDef.minArgs ? `-${fnDef.maxArgs}` : ''} argument(s)`);
        }
        return { kind: 'call', fn: lower, args };
      }

      if (tok.name === 't' || lower === 't') {
        return { kind: 'var', name: 't' };
      }
      if (tok.name === 'L' || lower === 'l') {
        return { kind: 'var', name: 'L' };
      }
      if (Object.hasOwn(CONSTANTS, lower)) {
        return { kind: 'number', value: CONSTANTS[lower] };
      }
      throw new Error(`Unknown identifier "${tok.name}"`);
    }

    throw new Error('Unexpected token');
  }
}

function evalNode(node: ExprNode, t: number, chordLength: number): number {
  switch (node.kind) {
    case 'number':
      return node.value;
    case 'var':
      return node.name === 't' ? t : chordLength;
    case 'unary': {
      const value = evalNode(node.arg, t, chordLength);
      return node.op === '-' ? -value : value;
    }
    case 'binary': {
      const left = evalNode(node.left, t, chordLength);
      const right = evalNode(node.right, t, chordLength);
      switch (node.op) {
        case '+':
          return left + right;
        case '-':
          return left - right;
        case '*':
          return left * right;
        case '/':
          return left / right;
        case '^':
          return left ** right;
        default:
          return NaN;
      }
    }
    case 'call': {
      const fnDef = FUNCTIONS[node.fn];
      const args = node.args.map(arg => evalNode(arg, t, chordLength));
      return fnDef.invoke(args);
    }
  }
}

export type CompiledPinFormulaResult = { ok: true; evaluate(t: number, chordLength: number): number } | { ok: false; error: string };

export function compilePinFormula(expression: string): CompiledPinFormulaResult {
  const trimmed = expression.trim();
  if (!trimmed) {
    return { ok: false, error: 'Formula cannot be empty' };
  }
  if (trimmed.length > MAX_EXPRESSION_LENGTH) {
    return { ok: false, error: 'Formula is too long' };
  }

  try {
    const tokens = tokenize(trimmed);
    if (!tokens.length) {
      return { ok: false, error: 'Formula cannot be empty' };
    }
    const ast = new Parser(tokens).parse();
    // Probe a few sample points so divide-by-zero or domain errors surface early.
    for (const sampleT of [0, 0.25, 0.5, 0.75, 1]) {
      const probe = evalNode(ast, sampleT, 20);
      if (!Number.isFinite(probe)) {
        return { ok: false, error: 'Formula produces non-finite values' };
      }
    }
    return {
      ok: true,
      evaluate: (t: number, chordLength: number) => evalNode(ast, t, chordLength)
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Invalid formula'
    };
  }
}
