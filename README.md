# payassure-settlement-engine

This project is a minimal NestJS + Prisma scaffold with a `settlement` module.

Quick start:

1. Install dependencies

```bash
npm install
```

2. Configure PostgreSQL connection

Copy the example `.env` and edit the `DATABASE_URL` to point to your PostgreSQL instance:

```bash
cp prisma/.env.example prisma/.env
# or create a project root .env with DATABASE_URL
# edit prisma/.env and set your credentials
```

3. Generate Prisma client and apply migrations

```bash
npx prisma generate
npx prisma migrate dev --name init
npm run prisma:seed
```

4. Run in dev mode

```bash
npm run start:dev
```

Open Swagger UI at http://localhost:3000/api and call `GET /settlement/hello`.

Core settlement and reconciliation engine for the PayAssure financial platform.

## Run with Docker Compose

Docker Compose starts the API and PostgreSQL database. The API waits for the
database health check, applies Prisma migrations on startup, and exposes its
health endpoint at `http://localhost:3000/payassure/health`.

1. Copy the example environment file and replace the placeholder credentials:

   ```bash
   cp .env.example .env
   ```

2. Build and start the services:

   ```bash
   docker compose up --build -d
   ```

3. Follow API startup and migration logs:

   ```bash
   docker compose logs -f api
   ```

The API and Swagger UI are available at `http://localhost:3000` and
`http://localhost:3000/api` by default. Set `APP_PORT` in `.env` to change the
port used by the app and exposed by Docker Compose.
Integration settings (such as bank, M-Pesa, and SMTP credentials) can also be
added to `.env`; do not commit that file. For integrations that use a private
key, mount the key into the container and set the corresponding path variable
rather than adding the key to the image.

PostgreSQL data is stored in the `postgres_data` named volume and survives
container recreation. `docker compose down -v` also deletes that database
volume and its data.

## CORS configuration

Set `CORS_ORIGIN` in the API deployment environment to allow the documentation
site to call the API:

```env
CORS_ORIGIN=https://docs.payassure.co.ke
```

Additional origins can be included as a comma-separated list, for example
`CORS_ORIGIN=https://docs.payassure.co.ke,https://app.payassure.co.ke`.

## Registration email settings

Set these environment variables to send the payment activation secret after onboarding registration:

```env
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=your-smtp-user
SMTP_PASS=your-smtp-password
SMTP_FROM=PayAssure <no-reply@example.com>
```

To verify SMTP delivery, call the public `POST /email/test` endpoint from Swagger
at `http://localhost:3000/api`. It accepts a recipient plus an optional message:

```json
{
  "to": "you@example.com",
  "message": "Checking that SMTP delivery works."
}
```

Without `message`, it sends a default test message. A successful response means
the SMTP server accepted the email; check the recipient's inbox (and spam folder)
to confirm delivery.
