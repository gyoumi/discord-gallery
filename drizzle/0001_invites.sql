CREATE TABLE "gallery_invites" (
	"gallery_id" text NOT NULL,
	"user_id" text NOT NULL,
	"invited_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gallery_invites_gallery_id_user_id_pk" PRIMARY KEY("gallery_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "images" ADD COLUMN "storage_guild_id" text;--> statement-breakpoint
ALTER TABLE "gallery_invites" ADD CONSTRAINT "gallery_invites_gallery_id_galleries_id_fk" FOREIGN KEY ("gallery_id") REFERENCES "public"."galleries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gallery_invites" ADD CONSTRAINT "gallery_invites_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "gallery_invites_user_idx" ON "gallery_invites" USING btree ("user_id");