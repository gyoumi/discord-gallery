function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}. Copy .env.example to .env and fill it in.`);
  return value;
}

export const config = {
  discordToken: () => required('DISCORD_TOKEN'),
  devGuildId: () => process.env.DEV_GUILD_ID || null,
  databaseUrl: () => required('DATABASE_URL'),
};
