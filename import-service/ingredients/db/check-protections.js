// Proves the ingredients database rejects bad data on its own, connected as the API user (ingredients_app).
// Everything runs inside one transaction that is rolled back: nothing is left in the database.
//   npm run db:check:ingredients
require('dotenv').config({ quiet: true });
const { Client } = require('pg');

const cases = [
  // ingredients
  ['valid ingredient is accepted', true,
    `INSERT INTO ingredients (id, name, default_unit, category) VALUES ('ing-test-leek', 'Test leek', '', 'vegetable')`],
  ['same name in different case ("onion" vs "Onion")', false,
    `INSERT INTO ingredients (id, name, default_unit) VALUES ('ing-onion-two', 'onion', '')`],
  ['id without the "ing-" prefix', false,
    `INSERT INTO ingredients (id, name, default_unit) VALUES ('leek2', 'Leek two', '')`],
  ['id with capitals / spaces', false,
    `INSERT INTO ingredients (id, name, default_unit) VALUES ('ing-Big Leek', 'Big leek', '')`],
  ['HTML / script in the name (stored XSS)', false,
    `INSERT INTO ingredients (id, name, default_unit) VALUES ('ing-xss', '<script>alert(1)</script>', '')`],
  ['name with spaces around it', false,
    `INSERT INTO ingredients (id, name, default_unit) VALUES ('ing-pad', '  Padded ', '')`],
  ['1-letter name', false,
    `INSERT INTO ingredients (id, name, default_unit) VALUES ('ing-x', 'X', '')`],
  ['name longer than 60 characters', false,
    `INSERT INTO ingredients (id, name, default_unit) VALUES ('ing-long', '${'a'.repeat(61)}', '')`],
  ['unit that does not exist', false,
    `INSERT INTO ingredients (id, name, default_unit) VALUES ('ing-bad-unit', 'Bad unit', 'bucket')`],
  ['unknown category', false,
    `INSERT INTO ingredients (id, name, default_unit, category) VALUES ('ing-bad-cat', 'Bad cat', 'g', 'poison')`],
  ['rename is allowed and updated_at is set by the trigger', true,
    `DO $$ BEGIN
       UPDATE ingredients SET name = 'Test leeky' WHERE id = 'ing-test-leek';
       IF (SELECT updated_at FROM ingredients WHERE id = 'ing-test-leek') < now() - interval '1 minute' THEN
         RAISE EXCEPTION 'updated_at not set';
       END IF;
     END $$`],
  ['API fakes updated_at (fake history)', false, `UPDATE ingredients SET updated_at = '2000-01-01' WHERE id = 'ing-test-leek'`],
  ['API changes an id (breaks other services)', false, `UPDATE ingredients SET id = 'ing-hacked' WHERE id = 'ing-onion'`],
  ['API unlocks a locked ingredient', false, `UPDATE ingredients SET locked = false WHERE id = 'ing-onion'`],
  ['API deletes a locked ingredient', false, `DELETE FROM ingredients WHERE id = 'ing-onion'`],
  ['API edits an alias in place', false, `UPDATE ingredient_aliases SET alias = 'evil' WHERE alias = 'onions'`],
  // aliases
  ['valid alias is accepted', true,
    `INSERT INTO ingredient_aliases (ingredient_id, alias) VALUES ('ing-test-leek', 'test leeks')`],
  ['alias already used by another ingredient (ambiguous)', false,
    `INSERT INTO ingredient_aliases (ingredient_id, alias) VALUES ('ing-test-leek', 'onions')`],
  ['alias with capitals', false,
    `INSERT INTO ingredient_aliases (ingredient_id, alias) VALUES ('ing-test-leek', 'Leeks')`],
  ['alias for an ingredient that does not exist', false,
    `INSERT INTO ingredient_aliases (ingredient_id, alias) VALUES ('ing-ghost', 'ghost')`],
  ['deleting an ingredient also deletes its aliases', true,
    `DO $$ BEGIN
       DELETE FROM ingredients WHERE id = 'ing-test-leek';
       IF EXISTS (SELECT 1 FROM ingredient_aliases WHERE ingredient_id = 'ing-test-leek') THEN
         RAISE EXCEPTION 'orphan aliases left';
       END IF;
     END $$`],
  // units are fixed reference data
  ['API adds a unit', false, `INSERT INTO units (code, kind, to_base) VALUES ('bucket', 'volume', 10000)`],
  ['API changes a conversion (1 cup = 1 ml)', false, `UPDATE units SET to_base = 1 WHERE code = 'cup'`],
  ['API deletes a unit', false, `DELETE FROM units WHERE code = 'g'`],
  // import log is append-only
  ['import attempt is recorded', true,
    `INSERT INTO import_log (user_id, url_host, status) VALUES ('user-1', 'www.allrecipes.com', 'ok')`],
  ['full URL stored instead of website name', false,
    `INSERT INTO import_log (user_id, url_host, status) VALUES ('user-1', 'https://evil.com/a?token=x', 'ok')`],
  ['unknown import status', false,
    `INSERT INTO import_log (user_id, url_host, status) VALUES ('user-1', 'site.com', 'hacked')`],
  ['empty user id', false,
    `INSERT INTO import_log (user_id, url_host, status) VALUES ('', 'site.com', 'ok')`],
  ['API edits the import log (hide tracks)', false, `UPDATE import_log SET status = 'ok'`],
  ['API deletes the import log (hide tracks)', false, `DELETE FROM import_log`],
  // admin audit log is append-only
  ['admin change is recorded', true,
    `INSERT INTO dictionary_audit (admin_id, action, ingredient_id, detail) VALUES ('admin-1', 'update', 'ing-onion', 'name')`],
  ['unknown audit action', false,
    `INSERT INTO dictionary_audit (admin_id, action, ingredient_id) VALUES ('admin-1', 'hack', 'ing-onion')`],
  ['API edits the audit log (hide tracks)', false, `UPDATE dictionary_audit SET admin_id = 'someone-else'`],
  ['API deletes the audit log (hide tracks)', false, `DELETE FROM dictionary_audit`],
  // structure
  ['API drops a table', false, `DROP TABLE ingredients`],
  ['API creates a table', false, `CREATE TABLE evil (id int)`],
  ['API wipes a table with TRUNCATE', false, `TRUNCATE ingredients CASCADE`],
  ['API changes the trigger function', false,
    `CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$`]
];

(async () => {
  const db = new Client({ connectionString: process.env.INGREDIENTS_DATABASE_URL });
  await db.connect();
  const who = (await db.query('SELECT current_user')).rows[0].current_user;
  console.log(`connected as ${who}\n`);

  let pass = 0;
  await db.query('BEGIN');
  for (const [name, shouldWork, sql] of cases) {
    await db.query('SAVEPOINT s');
    let worked = true;
    let why = '';
    try {
      await db.query(sql);
    } catch (error) {
      worked = false;
      why = `${error.code} ${error.constraint || error.message}`;
      await db.query('ROLLBACK TO SAVEPOINT s');
    }
    const ok = worked === shouldWork;
    if (ok) pass += 1;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${shouldWork ? 'accepted' : 'rejected'}: ${name}${why ? `  (${why})` : ''}`);
  }

  // SQL injection attempt sent the safe way (parameter): treated as text, nothing executed
  const evil = "onion'; DROP TABLE ingredients; --";
  try {
    await db.query('SELECT ingredient_id FROM ingredient_aliases WHERE alias = $1', [evil]);
    const still = (await db.query("SELECT to_regclass('public.ingredients') IS NOT NULL AS exists")).rows[0].exists;
    console.log(`${still ? 'PASS' : 'FAIL'}  SQL injection in a parameter is treated as text, ingredients table still exists`);
    if (still) pass += 1;
  } catch (error) {
    console.log('FAIL  injection test errored:', error.code);
  }

  await db.query('ROLLBACK');
  await db.end();
  const total = cases.length + 1;
  console.log(`\n${pass}/${total} passed, transaction rolled back (no data kept)`);
  process.exit(pass === total ? 0 : 1);
})().catch((error) => {
  console.error('could not run:', error.code || error.message);
  process.exit(1);
});
