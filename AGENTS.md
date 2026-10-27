# Project delivery rule

After every successfully implemented feature:

1. Run the relevant focused tests, the complete test suite, TypeScript checking, and `git diff --check`.
2. Commit only the files belonging to that feature; never include unrelated or unfinished working-tree changes.
3. Confirm the active GitHub CLI account is `K1NGD4VID` and local `main` is synchronized with `origin/main`, then push the feature commit.
4. Run `npm run deploy:dry-run` from a clean checkout of the exact pushed commit.
5. Deploy that exact commit to Cloudflare with `npm run deploy`.
6. Verify the production `/health` endpoint after deployment and report the commit and deployed Worker version.

Do not deploy when verification fails, the pushed commit differs from the deployment checkout, or the production health check fails. Preserve unrelated local work throughout this process.
