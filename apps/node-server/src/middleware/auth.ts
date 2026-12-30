import { createRequireAuth } from '@runko-chat/shared/middleware/auth';

import { auth } from '../auth.js';
import { db, flavor } from '../db/instance.js';
import { createDevSessionReader } from '../dev-auth.js';

export const requireAuth = createRequireAuth(
  createDevSessionReader(auth, db, flavor),
);
