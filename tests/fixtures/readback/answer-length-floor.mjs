// A deployment's own policy, as eval.plugins loads one, from #1057: an answer to an ask of more than 40 characters must be
// at least 80 characters long. Its result says what it counted against what floor, and names no source for the floor.
// tests/fixtures/readback/make-rows-stored-at-rules-3.mts loads it to make a row whose fire composer rules 3 read as
// standing at a number Iris ships, and which rules 4 read as the gate it is. It reads the ask without checking that one
// was sent, so on a call with no ask it throws.
export default {
  name: 'answer_length_floor',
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
      ruleName: 'answer_length_floor',
      passed,
      score: passed ? 1 : 0,
      message: passed ? 'Long enough' : 'Too short for its ask',
      evidence: [{ type: 'count', stat: 'length', unit: 'chars', value: ctx.output.length, threshold: 80 }],
    };
  },
};
