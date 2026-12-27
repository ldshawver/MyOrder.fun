# Zappy staging ADI token handoff

This applies to staging only. It does not modify `/opt/alavont`, production
Compose files, or production environment files.

The protected target is:

```text
/home/serveradmin/.myorder-secrets/myorder-staging-marklife-x2.env
```

The age identity is server-side only at
`/home/serveradmin/.myorder-secrets/zappy-staging.agekey` (mode `0600`). Its
public recipient is published separately to ADI Codex. Do not copy the
identity, decrypted token, or resulting env file into Git, chat, shell history,
logs, Docker build arguments, or browser variables.

## Provisioning procedure

1. ADI Codex encrypts the token file with the published recipient:

   ```sh
   printf '%s' "$ZAPPY_STAGING_TOKEN" | age -r AGE_RECIPIENT_FROM_MYORDER -o zappy-staging-token.age
   ```

2. Transfer `zappy-staging-token.age` with mode `0600` to a protected
   server-side directory. It must contain only the token, with no explanatory
   text.

3. On the staging server, install the distro `age` package if it is absent,
   then run the following without shell tracing. It validates the token and
   atomically replaces only the three Zappy settings in the existing protected
   staging env file. Nothing is printed.

   ```sh
   set +x
   umask 077
   ENV=/home/serveradmin/.myorder-secrets/myorder-staging-marklife-x2.env
   IDENTITY=/home/serveradmin/.myorder-secrets/zappy-staging.agekey
   CIPHERTEXT=/home/serveradmin/.myorder-secrets/zappy-staging-token.age
   TOKEN="$(age -d -i "$IDENTITY" "$CIPHERTEXT")"
   test -n "$TOKEN" && test "${#TOKEN}" -le 4096 && ! printf %s "$TOKEN" | grep -q '[[:cntrl:]]'
   TMP="$(mktemp /home/serveradmin/.myorder-secrets/.zappy-env.XXXXXX)"
   trap 'rm -f "$TMP"; unset TOKEN' EXIT
   awk -F= '!/^(ZAPPY_AI_BASE_URL|ZAPPY_AI_MODEL|ZAPPY_AI_API_KEY)=/' "$ENV" >"$TMP"
   printf '%s\n' 'ZAPPY_AI_BASE_URL=https://VERIFIED_PRIVATE_ADI_HOST:VERIFIED_PORT/v1' 'ZAPPY_AI_MODEL=VERIFIED_ADI_MODEL' >>"$TMP"
   printf 'ZAPPY_AI_API_KEY=%s\n' "$TOKEN" >>"$TMP"
   chmod 600 "$TMP"
   mv -f "$TMP" "$ENV"
   unset TOKEN
   rm -f "$CIPHERTEXT"
   trap - EXIT
   ```

Replace the verified private endpoint and model placeholders only after ADI Codex confirms the authenticated gateway
endpoint. Before guarded staging deployment, verify permissions and only the
presence—not values—of the three keys.

## Synthetic acceptance setup

Create two approved, tenant-scoped synthetic customer accounts and two approved
CSR accounts. Clock in exactly one CSR to an eligible sales box for normal
handoff tests, then clock in both for competing-claim tests. Register distinct
test-browser push subscriptions and verified test-only SMS numbers. Do not use
customer data, real phone numbers, or production Clerk identities.
