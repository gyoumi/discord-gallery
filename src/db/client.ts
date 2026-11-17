import { config } from '../config.js';
import { connect } from './connect.js';

export const { sql, db } = connect(config.databaseUrl());
export type { Db, Executor } from './connect.js';
