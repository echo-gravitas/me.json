import cors from 'cors';
import dotenv from 'dotenv';
import express, { type Request, type Response } from 'express';
import helmet from 'helmet';
import { nanoid } from 'nanoid';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import logger from './logger.js';

type JsonPrimitive = string | number | boolean | null;
type JsonArray = JsonValue[];
type JsonObject = { [key: string]: JsonValue };
type JsonValue = JsonPrimitive | JsonArray | JsonObject;

type KeyPathResult =
  | {
      value: JsonValue;
      error?: never;
    }
  | {
      value?: never;
      error: string;
    };

type UserRow = {
  id: string;
  data: JsonValue;
};

type UserParams = {
  id: string;
};

type NestedUserParams = {
  id: string;
  path?: string | string[];
};

const getErrorMessage = (error: unknown): string => {
  if (error instanceof AggregateError) {
    const messages = error.errors.map((innerError) =>
      getErrorMessage(innerError),
    );

    return messages.length > 0
      ? `${error.name}: ${messages.join('; ')}`
      : error.name;
  }

  if (error instanceof Error) {
    return error.message || error.name;
  }

  return String(error);
};

// Dynamically select the correct .env file based on NODE_ENV
const envFile =
  process.env.NODE_ENV === 'production'
    ? '.env.production'
    : process.env.NODE_ENV === 'test'
      ? '.env.test'
      : '.env.development';

dotenv.config({ path: fs.existsSync(envFile) ? envFile : '.env' });

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set('trust proxy', true);

const PORT = process.env.PORT || 3001;
const SCHEMA_PATH = path.join(__dirname, '..', 'schema.json');
const ME_JSON_PATH = path.join(__dirname, '..', 'me.json');
const { Pool } = pg;

const dbPort = process.env.DB_PORT ? Number(process.env.DB_PORT) : undefined;

const pool = new Pool({
  user: process.env.DB_USER,
  host: process.env.DB_HOST,
  database: process.env.DB_NAME,
  password: process.env.DB_PASSWORD,
  port: Number.isNaN(dbPort) ? undefined : dbPort,
});

app.use(helmet());
app.use(express.json());
app.use(
  cors({
    origin: '*',
    methods: ['GET'],
  }),
);

/**
 * Recursively sanitizes a JSON object by replacing all string values with empty strings,
 * all numbers with 0, and preserving the structure. Used to generate a schema template.
 */
const sanitizeJson = (data: JsonValue): JsonValue => {
  if (Array.isArray(data)) {
    return data.length > 0 ? [sanitizeJson(data[0] as JsonValue)] : [];
  } else if (typeof data === 'object' && data !== null) {
    const sanitized: JsonObject = {};
    for (const key in data) {
      sanitized[key] = sanitizeJson(data[key] as JsonValue);
    }
    return sanitized;
  } else if (typeof data === 'string') {
    return '';
  } else if (typeof data === 'number') {
    return 0;
  } else {
    return data;
  }
};

/**
 * Updates the schema.json file by sanitizing the me.json file.
 * If neither file exists, logs an error and exits the process.
 */
const updateSchema = (): void => {
  try {
    if (fs.existsSync(ME_JSON_PATH)) {
      const rawData = fs.readFileSync(ME_JSON_PATH, 'utf-8');
      const parsedData = JSON.parse(rawData) as JsonValue;
      const sanitizedData = sanitizeJson(parsedData);
      fs.writeFileSync(SCHEMA_PATH, JSON.stringify(sanitizedData, null, 2));
      logger.info('🔥 schema.json updated successfully');
    } else if (!fs.existsSync(SCHEMA_PATH)) {
      logger.error(
        '❌ Neither me.json nor schema.json exists. Server shutting down',
      );
      process.exit(1);
    }
  } catch (error: unknown) {
    logger.error('❌ Error updating schema.json: %s', getErrorMessage(error));
    process.exit(1);
  }
};

updateSchema(); // Initial check and update before starting the server

/**
 * Root route handler.
 * Returns a 400 error if no user ID is provided.
 */
app.get('/', async (req: Request, res: Response) => {
  try {
    logger.warn(
      `❌ ${req.headers['x-forwarded-for'] || req.ip} did not provide a user ID`,
    );
    res.status(400).json({
      error: 'Bad Request',
      details:
        'Please provide at least a user ID, or request /users to get a list of available user IDs',
    });
  } catch (error: unknown) {
    const details = getErrorMessage(error);
    logger.error('Database error: %s', details);
    res.status(500).json({ error: 'Database error', details });
  }
});

/**
 * Returns the latest me.json schema.
 */
app.get('/schema', (req: Request, res: Response) => {
  try {
    const schemaData = fs.readFileSync(SCHEMA_PATH, 'utf-8');
    logger.info(
      `🔥 ${req.headers['x-forwarded-for'] || req.ip} requested the schema JSON file`,
    );
    res.json(JSON.parse(schemaData) as JsonValue);
  } catch {
    logger.error('❌ Could not send JSON schema');
    res.status(500).json({ error: 'Could not send JSON schema' });
  }
});

/**
 * Retrieves and displays all user IDs in the database.
 */
app.get('/users', async (req: Request, res: Response) => {
  try {
    const query = `
      SELECT id
      FROM mejson_data
    `;
    const result = await pool.query<Pick<UserRow, 'id'>>(query);
    const userIDs = result.rows.map((row) => row.id);
    logger.info(
      `🔥 ${req.headers['x-forwarded-for'] || req.ip} requested the list of all available user IDs`,
    );
    res.json({ userIDs });
  } catch (error: unknown) {
    const details = getErrorMessage(error);
    logger.error(`❌ Database error: ${details}`);
    res.status(500).json({ error: 'Database error', details });
  }
});

/**
 * Retrieves JSON data for a specific user.
 */
app.get('/:id', async (req: Request<UserParams>, res: Response) => {
  try {
    const { id } = req.params;
    const query = `
      SELECT data
      FROM mejson_data
      WHERE id = $1
    `;
    const result = await pool.query<Pick<UserRow, 'data'>>(query, [id]);

    if (result.rows.length === 0) {
      logger.warn(
        `❌ ${req.headers['x-forwarded-for'] || req.ip} requested data for non-existent user with ID ${id}`,
      );
      return res
        .status(404)
        .json({ error: `User with ID ${id} does not exist` });
    }

    logger.info(
      `🔥 ${req.headers['x-forwarded-for'] || req.ip} requested the dataset for user with ID ${id}`,
    );
    res.json(result.rows[0]?.data);
  } catch (error: unknown) {
    const details = getErrorMessage(error);
    logger.error('Database error: %s', details);
    res.status(500).json({ error: 'Database error', details });
  }
});

/**
 * Safely traverses a nested object using a key path (e.g., "foo/bar/0").
 * Supports array access and filters out empty keys.
 */
const getValueByKeyPath = (
  obj: JsonValue,
  keyPath: string | undefined,
  maxDepth = 10,
): KeyPathResult => {
  if (!keyPath) return { error: 'No key path provided' };
  const keys = keyPath.split('/').filter((key) => !!key);

  if (keys.length === 0) return { error: 'No key path provided' };
  if (keys.length > maxDepth)
    return { error: `Key path too deep (max ${maxDepth})` };

  let value: JsonValue = obj;
  for (const key of keys) {
    if (Array.isArray(value) && /^\d+$/.test(key)) {
      const idx = Number(key);
      if (idx < value.length) {
        value = value[idx] as JsonValue;
      } else {
        return { error: `Array index '${key}' out of bounds` };
      }
    } else if (
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.prototype.hasOwnProperty.call(value, key)
    ) {
      value = value[key] as JsonValue;
    } else {
      return { error: `Key '${key}' does not exist` };
    }
  }
  return { value };
};

/**
 * Retrieves nested JSON data for a user based on a key path.
 */
app.get(
  '/:id{/*path}',
  async (req: Request<NestedUserParams>, res: Response) => {
    try {
      const { id } = req.params;
      let keyPath = req.params.path;

      // Express v5: keyPath is now an array if the route uses a splat/wildcard
      if (Array.isArray(keyPath)) {
        keyPath = keyPath.join('/');
      }

      // Check if the user exists by fetching the entire JSON data.
      const userQuery = 'SELECT data FROM mejson_data WHERE id = $1';
      const userResult = await pool.query<Pick<UserRow, 'data'>>(userQuery, [
        id,
      ]);

      if (userResult.rows.length === 0) {
        logger.warn(
          `❌ ${req.headers['x-forwarded-for'] || req.ip} requested data for non-existent user with ID ${id}`,
        );
        return res
          .status(404)
          .json({ error: `User with ID ${id} does not exist` });
      }

      const result = getValueByKeyPath(userResult.rows[0]?.data, keyPath);

      if (result.error) {
        logger.warn(
          `❌ ${req.headers['x-forwarded-for'] || req.ip} requested invalid key path '${keyPath}' for user ${id}: ${result.error}`,
        );
        return res.status(404).json({
          error: `Invalid key path: ${result.error}`,
        });
      }

      // Respond with the last key and its value, or the value itself if it's a primitive/array/object
      const keys = keyPath ? keyPath.split('/').filter(Boolean) : [];
      const lastKey = keys.length > 0 ? keys[keys.length - 1] : undefined;
      const responseData = lastKey ? { [lastKey]: result.value } : result.value;
      logger.info(
        `🔥 ${req.headers['x-forwarded-for'] || req.ip} requested key path '${keyPath}' for user with ID ${id}`,
      );
      res.json(responseData);
    } catch (error: unknown) {
      const details = getErrorMessage(error);
      logger.error('Database error: %s', details);
      res.status(500).json({ error: 'Database error', details });
    }
  },
);

/**
 * Receives a JSON payload and saves it to the database with a new unique ID.
 */
app.post('/add', async (req: Request, res: Response) => {
  try {
    const data = req.body as JsonValue | undefined;

    if (!data) {
      return res.status(400).json({
        error: 'Bad Request',
        details: 'No JSON payload provided',
      });
    }

    const id = nanoid();

    const query = `
      INSERT INTO mejson_data (id, data)
      VALUES ($1, $2)
      RETURNING id
    `;
    const result = await pool.query<Pick<UserRow, 'id'>>(query, [id, data]);

    logger.info(
      `🔥 ${req.headers['x-forwarded-for'] || req.ip} successfully created a new entry with ID ${id}`,
    );
    res.status(201).json(result.rows[0]);
  } catch (error: unknown) {
    const details = getErrorMessage(error);
    logger.error('Database error: %s', details);
    res.status(500).json({ error: 'Database error', details });
  }
});

/**
 * Starts the server and listens on the specified port.
 * Only runs if not in test mode.
 */
if (process.env.NODE_ENV !== 'test') {
  app.listen(PORT, () => {
    logger.info(
      `🚀 API is running on ${process.env.PORT} in ${process.env.NODE_ENV} mode`,
    );
  });
}

export { app, pool };
export default app;
