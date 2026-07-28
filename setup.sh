#!/usr/bin/env bash
set -euo pipefail
npm install
npx playwright install chromium
printf '\nSetup complete. Run: npm run login\n'
