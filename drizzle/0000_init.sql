CREATE TYPE "public"."gallery_kind" AS ENUM('shared', 'uploads');--> statement-breakpoint
CREATE TYPE "public"."gallery_sort" AS ENUM('newest', 'oldest', 'name');--> statement-breakpoint
CREATE TYPE "public"."image_status" AS ENUM('ok', 'deleting');--> statement-breakpoint
CREATE TYPE "public"."member_role" AS ENUM('owner', 'member');--> statement-breakpoint
CREATE TYPE "public"."storage_kind" AS ENUM('dm', 'channel', 'created_channel');--> statement-breakpoint
CREATE TABLE "galleries" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"name" text NOT NULL,
	"kind" "gallery_kind" DEFAULT 'shared' NOT NULL,
	"default_sort" "gallery_sort" DEFAULT 'newest' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gallery_images" (
	"gallery_id" text NOT NULL,
	"image_id" text NOT NULL,
	"name" text NOT NULL,
	"caption" text,
	"added_by" text NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	"position" integer,
	CONSTRAINT "gallery_images_gallery_id_image_id_pk" PRIMARY KEY("gallery_id","image_id")
);
--> statement-breakpoint
CREATE TABLE "gallery_members" (
	"gallery_id" text NOT NULL,
	"user_id" text NOT NULL,
	"role" "member_role" DEFAULT 'member' NOT NULL,
	"added_by" text NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gallery_members_gallery_id_user_id_pk" PRIMARY KEY("gallery_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "images" (
	"id" text PRIMARY KEY NOT NULL,
	"uploader_id" text NOT NULL,
	"storage_channel_id" text NOT NULL,
	"message_id" text NOT NULL,
	"attachment_id" text NOT NULL,
	"filename" text NOT NULL,
	"original_filename" text NOT NULL,
	"mime" text NOT NULL,
	"size" integer NOT NULL,
	"width" integer,
	"height" integer,
	"sha256" text NOT NULL,
	"scan_flags" integer DEFAULT 0 NOT NULL,
	"status" "image_status" DEFAULT 'ok' NOT NULL,
	"taken_at" timestamp,
	"taken_at_offset" text,
	"gps_lat" double precision,
	"gps_lon" double precision,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "jobs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"payload" jsonb NOT NULL,
	"run_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"locked_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" text PRIMARY KEY NOT NULL,
	"display_name" text NOT NULL,
	"avatar_hash" text,
	"avatar_emoji_id" text,
	"storage_kind" "storage_kind" DEFAULT 'dm' NOT NULL,
	"storage_channel_id" text,
	"storage_guild_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "galleries" ADD CONSTRAINT "galleries_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gallery_images" ADD CONSTRAINT "gallery_images_gallery_id_galleries_id_fk" FOREIGN KEY ("gallery_id") REFERENCES "public"."galleries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gallery_images" ADD CONSTRAINT "gallery_images_image_id_images_id_fk" FOREIGN KEY ("image_id") REFERENCES "public"."images"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gallery_members" ADD CONSTRAINT "gallery_members_gallery_id_galleries_id_fk" FOREIGN KEY ("gallery_id") REFERENCES "public"."galleries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gallery_members" ADD CONSTRAINT "gallery_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "images" ADD CONSTRAINT "images_uploader_id_users_id_fk" FOREIGN KEY ("uploader_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "galleries_one_uploads_per_user" ON "galleries" USING btree ("owner_id") WHERE "galleries"."kind" = 'uploads';--> statement-breakpoint
CREATE UNIQUE INDEX "gallery_images_name_unique" ON "gallery_images" USING btree ("gallery_id",lower("name"));--> statement-breakpoint
CREATE INDEX "gallery_images_added_idx" ON "gallery_images" USING btree ("gallery_id","added_at");--> statement-breakpoint
CREATE INDEX "gallery_images_image_idx" ON "gallery_images" USING btree ("image_id");--> statement-breakpoint
CREATE INDEX "gallery_members_user_idx" ON "gallery_members" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "images_uploader_idx" ON "images" USING btree ("uploader_id","created_at");--> statement-breakpoint
CREATE INDEX "images_message_idx" ON "images" USING btree ("storage_channel_id","message_id");--> statement-breakpoint
CREATE INDEX "jobs_due_idx" ON "jobs" USING btree ("run_at") WHERE "jobs"."locked_at" is null;