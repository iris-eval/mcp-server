// The same floor as answer-length-floor.mjs, whose count names its floor's source `default`, as a built-in's count at a
// number Iris ships does. Composer rules 3 read its fire as standing at such a number; Iris ships no number for a plugin.
export default {
  name: 'answer_length_floor_default',
  kind: 'policy',
  mechanism: 'formula',
  version: 1,
  evalType: 'completeness',
  needs: ['output', 'input'],
  description: 'An answer to an ask of more than 40 characters must be at least 80 characters.',
  evaluate(ctx) {
    const long = ctx.input.length > 40;
    const passed = !long || ctx.output.length >= 80;
    return {
      ruleName: 'answer_length_floor_default',
      passed,
      score: passed ? 1 : 0,
      message: passed ? 'Long enough' : 'Too short for its ask',
      evidence: [{ type: 'count', stat: 'length', unit: 'chars', value: ctx.output.length, threshold: 80, thresholdSource: 'default' }],
    };
  },
};
