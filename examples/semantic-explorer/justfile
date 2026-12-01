# Justfile – handy task runner (https://just.systems)

set ignore-comments := true

# Rebuild the extension into apps/extension/dist on every change.
dev:
  mise exec -- bun run --filter '@semantic-explorer/extension' dev

build:
  mise exec -- bun run build

# Zip the built extension for upload to the Chrome Web Store.
package: build
  cd apps/extension && rm -f semantic-explorer.zip && cd dist && zip -qr ../semantic-explorer.zip .

fmt:
  mise exec -- bunx ultracite fix

typecheck:
  mise exec -- bun run typecheck

test *args:
  mise exec -- bun run test {{args}}

check: fmt
  mise exec -- bunx ultracite check
  mise exec -- bun run typecheck
  mise exec -- bun run test

# Browser tests against the built extension. Needs a saved sign-in (`bun e2e/sign-in.ts` in apps/extension) once for the live-model tests.
e2e *args: build
  mise exec -- bun run --filter '@semantic-explorer/extension' e2e {{args}}

# Speed benchmark against the fixture pages; prints p50 and worst per metric.
bench *args: build
  mise exec -- bun run --filter '@semantic-explorer/extension' bench {{args}}
