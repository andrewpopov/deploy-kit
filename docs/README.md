# deploy-kit docs

Durable docs only. Release notes live in `CHANGELOG.md`; usage lives in the
root `README.md`.

| Folder | What it holds | Default kind |
|---|---|---|
| [design/](./design/) | Specs for how deploy-kit features behave, such as `deploy --on-host` | design |
| [surveys/](./surveys/) | Dated, frozen reviews, such as the monitor design review | survey |

## Where does X go

- A spec or a decision about why a feature works as it does: `design/`.
- A one-time review or audit that later work cites: `surveys/`, named `YYYY-MM-DD-<slug>.md`.
- Install and usage instructions: the root `README.md`.
