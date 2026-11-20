function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}. Set it in .env (see .env.example) or in the host's environment.`);
  return value;
}

export const config = {
  discordToken: () => required('DISCORD_TOKEN'),
  devGuildId: () => process.env.DEV_GUILD_ID || null,
  databaseUrl: () => required('DATABASE_URL'),
};
