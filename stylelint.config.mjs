// systomic Stylelint companion: the CSS counterparts of the Oxlint rules in .oxlintrc.json.
// Rollout: every rule reports a warning, so `pnpm lint:design` never fails on it yet.
export default {
  extends: ['systomic/configs/stylelint.mjs'],
  defaultSeverity: 'warning',
  rules: {
    'systomic/focus-visible': [true, { severity: 'warning' }],
    'systomic/origin-aware-scale': [true, { severity: 'warning' }],
  },
};
