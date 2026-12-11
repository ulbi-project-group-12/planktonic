-- UL-526: a two-factor challenge after an external identity provider (Google) proved the first factor.
ALTER TYPE "two_factor_login_challenge_kind" ADD VALUE 'EXTERNAL';
