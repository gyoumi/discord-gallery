CREATE INDEX "images_uploader_sha256_idx" ON "images" USING btree ("uploader_id","sha256");--> statement-breakpoint
CREATE INDEX "images_sha256_idx" ON "images" USING btree ("sha256");