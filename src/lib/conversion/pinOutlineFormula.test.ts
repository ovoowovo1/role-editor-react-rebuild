import { describe, expect, it } from 'vitest';
import { compilePinFormula, PIN_OUTLINE_FORMULA_PRESETS } from './pinOutlineFormula';

describe('pinOutlineFormula', () => {
  it('evaluates arithmetic, right-associative power, variables, and functions', () => {
    const compiled = compilePinFormula('2^3^2 + 10 * sin(pi * t) - L / 4');
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    // 2^(3^2) = 512, sin(pi*0.5) = 1, L/4 = 5 -> 517
    expect(compiled.evaluate(0.5, 20)).toBeCloseTo(517, 6);
  });

  it('compiles and evaluates all built-in presets with finite outputs', () => {
    for (const preset of PIN_OUTLINE_FORMULA_PRESETS) {
      const compiled = compilePinFormula(preset.expression);
      expect(compiled.ok).toBe(true);
      if (!compiled.ok) continue;
      for (let i = 0; i <= 10; i += 1) {
        const val = compiled.evaluate(i / 10, 30);
        expect(Number.isFinite(val)).toBe(true);
      }
    }
  });

  it('supports clamp, min, max, abs, sqrt, pow, and unary minus', () => {
    const compiled = compilePinFormula('clamp(-abs(t - 0.5) * 20, -6, 6) + pow(2, 3)');
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    expect(compiled.evaluate(0, 10)).toBeCloseTo(2, 6);
    expect(compiled.evaluate(0.5, 10)).toBeCloseTo(8, 6);
  });

  it('rejects empty, unknown identifiers, syntax errors, and division by zero', () => {
    expect(compilePinFormula('').ok).toBe(false);
    expect(compilePinFormula('   ').ok).toBe(false);
    expect(compilePinFormula('foo(t)').ok).toBe(false);
    expect(compilePinFormula('1 / 0').ok).toBe(false);
    expect(compilePinFormula('sin(pi * t').ok).toBe(false);
    expect(compilePinFormula('window.alert(1)').ok).toBe(false);
  });
});
