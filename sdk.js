import { homedir } from 'node:os';
import { join } from 'node:path';

export const sdk = process.env.LUNA_SDK || join(homedir(), 'Library/Application Support/LUNA Builder SDK');
