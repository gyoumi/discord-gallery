CREATE TYPE "public"."post_kind" AS ENUM('gallery', 'image');--> statement-breakpoint
CREATE TABLE "public_posts" (
	"message_id" text PRIMARY KEY NOT NULL,
	"channel_id" text NOT NULL,
	"kind" "post_kind" NOT NULL,
	"gallery_id" text NOT NULL,
	"image_id" text,
	"posted_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "public_posts" ADD CONSTRAINT "public_posts_posted_by_users_id_fk" FOREIGN KEY ("posted_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "public_posts_gallery_idx" ON "public_posts" USING btree ("gallery_id");