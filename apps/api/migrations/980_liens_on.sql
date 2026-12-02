-- Owner, 2 Dec 2026: "Switch liens on". The API's switch for liens (migration 400,
-- site_flags.liens_enabled) is turned on: a ruling that places a lien now places it, and lien
-- recovery reserves from the debtor's trades (docs/lien-recovery.md). The moderation service has its
-- own switch (MOD_LIEN_RECOVERY), on by default since the same change; either can still be turned
-- off on its own.
update site_flags set liens_enabled = true;
