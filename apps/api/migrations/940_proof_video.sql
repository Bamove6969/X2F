-- Owner Jess, 30 Nov 2026: dispute evidence may be a video as well as a picture ("You can upload a
-- video or a picture but automatic privacy filter tools only apply to pictures").
--
-- A video is stored exactly as a picture is: the ciphertext the uploader's device made
-- (@x2f/proof encryptProof), which the API cannot open. `media` is what the uploader declared on the
-- PUT (`?media=video`), kept only so the caps hold: a video is dispute evidence only (never a payment
-- proof or an unblurred copy), at most EVIDENCE_VIDEO_MAX_CIPHERTEXT (50 MiB) where a picture keeps
-- PROOF_MAX_CIPHERTEXT (4 MiB), and at most EVIDENCE_VIDEO_MAX_PER_SIDE of a side's evidence
-- (proofs/store.ts). Every row before this one is a picture. The receiving device decides what the
-- bytes are (the envelope's type, checked against the decrypted bytes' magic); `media` is never
-- believed for that.
alter table trade_proofs add column media text not null default 'picture' check (media in ('picture', 'video'));
alter table trade_proofs add constraint trade_proofs_video_is_evidence check (media = 'picture' or kind = 'evidence');
alter table trade_proofs drop constraint trade_proofs_ciphertext_check;
alter table trade_proofs add constraint trade_proofs_ciphertext_check
  check (octet_length(ciphertext) between 40 and (case when media = 'video' then 52428800 else 4194304 end));
