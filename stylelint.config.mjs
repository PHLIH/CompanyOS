// systomic Stylelint companion: the CSS counterparts of the Oxlint rules in .oxlintrc.json.
// Rollout: every rule reports a warning, so `pnpm lint:design` never fails on it yet.
// Stylelint 18 needs Node ^22.22.2 || ^24.15.0 || >=26.
// Scales match packages/ui/src/styles: --spacing 0.23rem (3.68px), radii from theme.css.
export default {
  extends: ['systomic/configs/stylelint.mjs'],
  defaultSeverity: 'warning',
  rules: {
    'systomic/focus-visible': [true, { severity: 'warning' }],
    'systomic/origin-aware-scale': [true, { severity: 'warning' }],
    'systomic/concentric-radius': [
      true,
      {
        severity: 'warning',
        spacing: 3.68,
        radii: { DEFAULT: 4, sm: 6, md: 8, lg: 10, xl: 14, '2xl': 16 },
      },
    ],
    'systomic/hit-slop': [true, { severity: 'warning', spacing: 3.68 }],
  },
  // apps/web sets maximumScale: 1, so iOS does not zoom into its 14px fields.
  overrides: [{ files: ['apps/web/**/*.css'], rules: { 'systomic/input-font-size': null } }],
};
