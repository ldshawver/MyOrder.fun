# Customer amounts owed

This feature supports signed customer balances while preserving prepaid-credit
and reservation constraints. Negative adjustments first use unreserved prepaid
credit, then increase `customer_credit_accounts.amount_owed`. Positive
adjustments reduce the amount owed first; only excess becomes prepaid credit.
Existing reserved credit remains backed and may finish its existing payment.
Refunds credited back to the account reduce debt before adding prepaid funds.

`amount_owed` is separate from prepaid funds. Migration 0091 adds a nonnegative
numeric column with default zero and a check constraint. It does not seed debts,
change existing balances, mark orders paid, charge PayPal, or alter historical
shift totals. Unsaved prior amounts cannot be reconstructed without evidence.

Authorized billing managers use Customer Credit & Amounts Owed. Each change
requires a reason; the ledger entry and before/after audit commit together.
Stable request keys protect retries and mismatched replays are rejected.
Amounts use whole cents and tenant/customer checks and foreign keys apply.
A positive adjustment is an accountable repayment/correction entry, not a
provider charge or proof that an original order was paid. Staff must verify and
identify the actual repayment/correction in its reason. Existing order cash and
provider payment ledgers remain separate and require normal reconciliation.

Any positive amount owed blocks NEW orders, including cash, digital, delegated
speed orders and unpaid replacement corrections. The final checkout transaction
locks the customer account against concurrent debt adjustments; an earlier quote
cannot bypass the check. Quotes also explain the balance restriction. Full
repayment clears the account block; store-wide closures still apply. Old order
payments are not automatically retried or prevented from completing.

Threat checks: cross-tenant adjustments/read access, forged customer identity,
unknown fields, precision/overflow, repeated/lost responses, mutation after
quoting, concurrent repayment/checkout, reservation preservation and rollback.
PostgreSQL tests must pass against the disposable schema. Staging and production
need migration 0091 before this build; retain the additive column on rollback.
Keep ordering closed until payment integration validation and owner reopening.
