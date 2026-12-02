# FuelSync

Minimal, zero-build vehicle fuel & expense tracker powered by plain HTML/CSS/JS, AWS Lambda, API Gateway HTTP API, DynamoDB, Cognito, S3, and CloudFront in a single CloudFormation stack (`fuelsync`).

## Structure

- `cloudformation.yaml` — Single CloudFormation template (`fuelsync` stack)
- `deploy.sh` — Packaging, stack deployment, `web/app/config.js` generation, S3 sync, and CloudFront invalidation (`--profile basil`)
- `backend/index.mjs` — Single Node.js 20.x ESM Lambda handler (API routes + daily exchange-rate schedule)
- `web/index.html`, `web/styles.css` — Landing page (`https://fuelsync.vberkoz.com/`)
- `web/app/` — Dashboard SPA (`https://fuelsync.vberkoz.com/app`)

## Deploy

```bash
./deploy.sh
```
