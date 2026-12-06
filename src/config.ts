function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}. Set it in .env (see .env.example) or in the host's environment.`);
  return value;
}

export const config = {
  discordToken: () => required('DISCORD_TOKEN'),
  devGuildId: () => process.env.DEV_GUILD_ID || null,
  databaseUrl: () => required('DATABASE_URL'),
  publicUrl: () => process.env.PUBLIC_URL?.trim().replace(/\/+$/, '') || null,
  port: () => {
    const raw = process.env.PORT?.trim();
    if (!raw) return 8080;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : 8080;
  },
};
