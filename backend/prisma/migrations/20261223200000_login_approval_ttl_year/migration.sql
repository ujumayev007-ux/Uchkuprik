-- The sign-in request response time can now be up to 1 year (525600 minutes).
-- The API accepts 15..525600; the lower bound here stays 5 so values saved earlier
-- (5..14) remain valid. No existing row is changed.
ALTER TABLE "tenants" DROP CONSTRAINT "tenants_login_approval_ttl_range";
ALTER TABLE "tenants"
  ADD CONSTRAINT "tenants_login_approval_ttl_range" CHECK ("loginApprovalTtlMinutes" BETWEEN 5 AND 525600);
