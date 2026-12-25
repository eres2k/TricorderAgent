'use strict';
/* The environment a command started by the agent runs in.

   .env is loaded into this process, so a plain spawn would hand every command
   the site password, the mail password and the API keys, and a model that runs
   `env` to look something up would print them into its own transcript. What a
   command needs (PATH, HOME, locale, CUDA and Python settings) does not have a
   secret-looking name; everything that does is left out.

     TRICORDER_EXEC_ENV_KEEP=HF_TOKEN,OTHER   keeps the named ones

   This prevents the accidental leak. It is not a sandbox: the same shell can
   still read every file this account can read. */

const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|COOKIE|PRIVATE_KEY|API_?KEY|ACCESS_KEY|_PW$|_PASS$)/i;

function childEnv(env = process.env) {
    const keep = new Set(String(env.TRICORDER_EXEC_ENV_KEEP || '').split(',').map(s => s.trim()).filter(Boolean));
    return Object.fromEntries(Object.entries(env).filter(([name]) => keep.has(name) || !SECRET_NAME.test(name)));
}

module.exports = { childEnv };
