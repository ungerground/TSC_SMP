import { Client, GatewayIntentBits, Partials } from 'discord.js';
import Anthropic from '@anthropic-ai/sdk';
import Database from 'better-sqlite3';
import { readFileSync } from 'fs';
import * as dotenv from 'dotenv';
dotenv.config();

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages,
  ],
  partials: [Partials.Channel],
});

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const AI_CHANNEL_ID     = process.env.AI_CHANNEL_ID || '1489941792395890728';
const AMP_URL           = 'https://panel.playtsc.com';
const AMP_USER          = process.env.AMP_USERNAME;
const AMP_PASS          = process.env.AMP_PASSWORD;
const MAX_HISTORY       = 20;
const RATE_LIMIT_MAX    = 5;
const RATE_LIMIT_WINDOW = 60;
const IGNORED_CHANNEL_IDS = new Set([]);

const MOD_ROLE_NAMES = {
  '851591203831939112':  'Staff',
  '1122441044353626202': 'Moderator',
  '850932588256165891':  'Admin',
  '1138549965937971331': 'Owner',
  '850932588242665506':  'Member',
};

function getHighestStaffRole(member) {
  if (!member) return null;
  const priority = ['1138549965937971331','850932588256165891','1122441044353626202','851591203831939112','850932588242665506'];
  for (const id of priority) {
    if (member.roles.cache.has(id)) return MOD_ROLE_NAMES[id];
  }
  return null;
}

const db = new Database('tsc-bot.db');
db.exec(`
  CREATE TABLE IF NOT EXISTS history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at INTEGER DEFAULT (strftime('%s', 'now'))
  );
  CREATE INDEX IF NOT EXISTS idx_channel ON history(channel_id, id);
  CREATE TABLE IF NOT EXISTS trivia_scores (
    user_id TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    score INTEGER DEFAULT 0,
    updated_at INTEGER DEFAULT (strftime('%s', 'now'))
  );
`);

function getHistory(channelId) {
  return db.prepare('SELECT role, content FROM history WHERE channel_id = ? ORDER BY id DESC LIMIT ?').all(channelId, MAX_HISTORY).reverse();
}
function addToHistory(channelId, role, content) {
  db.prepare('INSERT INTO history (channel_id, role, content) VALUES (?, ?, ?)').run(channelId, role, content);
  db.prepare(`DELETE FROM history WHERE channel_id = ? AND id NOT IN (SELECT id FROM history WHERE channel_id = ? ORDER BY id DESC LIMIT ?)`).run(channelId, channelId, MAX_HISTORY);
}
function clearHistory(channelId) {
  db.prepare('DELETE FROM history WHERE channel_id = ?').run(channelId);
}

const rateLimitMap = new Map();
function isRateLimited(userId) {
  const now = Date.now();
  const userData = rateLimitMap.get(userId) || { count: 0, resetAt: now + RATE_LIMIT_WINDOW * 1000 };
  if (now > userData.resetAt) { userData.count = 0; userData.resetAt = now + RATE_LIMIT_WINDOW * 1000; }
  userData.count++;
  rateLimitMap.set(userId, userData);
  return userData.count > RATE_LIMIT_MAX;
}

async function ampLogin() {
  const res = await fetch(`${AMP_URL}/API/Core/Login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify({ username: AMP_USER, password: AMP_PASS, token: '', rememberMe: false }),
  });
  const data = await res.json();
  if (!data.sessionID) throw new Error('AMP login failed: ' + JSON.stringify(data));
  return data.sessionID;
}

async function ampCall(endpoint, body = {}) {
  const sessionID = await ampLogin();
  const res = await fetch(`${AMP_URL}/API/${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify({ SESSIONID: sessionID, ...body }),
  });
  return res.json();
}

async function getServerStatus() {
  try {
    const data = await ampCall('ADSModule/GetInstances', {});
    process.stdout.write('AMP data keys: ' + Object.keys(data || {}).join(',') + ' result type: ' + typeof data?.result + '\n');
    const instances = Array.isArray(data) ? data : data?.result;
    if (!instances?.[0]?.AvailableInstances) return 'Could not reach the AMP panel.';
    const servers = [];
    for (const inst of instances[0].AvailableInstances) {
      const hiddenNames = ['proxy', 'database', 'ads'];
      if (hiddenNames.some(h => (inst.FriendlyName || inst.InstanceName).toLowerCase().includes(h))) continue;
      if (inst.Module === 'ADS') continue;
      const name = inst.FriendlyName || inst.InstanceName;
      const running = inst.Running;
      const emoji = running ? '🟢' : '🔴';
      const players = inst.Metrics?.['Active Users']?.RawValue ?? null;
      const maxP = inst.Metrics?.['Active Users']?.MaxValue ?? null;
      const playerStr = (players !== null && maxP !== null) ? ` | ${players}/${maxP} players` : '';
      servers.push(`${emoji} **${name}**${playerStr}`);
    }
    return servers.length ? servers.join('\n') : 'No instances found.';
  } catch (err) {
    const fs = await import('fs'); fs.appendFileSync('/tmp/tsc-amp-error.log', new Date().toISOString() + ' ' + err.message + ' ' + err.stack + '\n');
    return 'Could not reach the AMP panel.';
  }
}

async function getOnlinePlayers() {
  try {
    const data = await ampCall('ADSModule/GetInstances', {});
    process.stdout.write('AMP data keys: ' + Object.keys(data || {}).join(',') + ' result type: ' + typeof data?.result + '\n');
    const instances = Array.isArray(data) ? data : data?.result;
    if (!instances?.[0]?.AvailableInstances) return 'Could not reach the AMP panel.';
    const lines = [];
    for (const inst of instances[0].AvailableInstances) {
      if (!inst.Running || inst.Module === 'ADS') continue;
      const name = inst.FriendlyName || inst.InstanceName;
      const players = inst.Metrics?.['Active Users']?.RawValue ?? 0;
      const maxP = inst.Metrics?.['Active Users']?.MaxValue ?? '?';
      if (players > 0) lines.push(`🎮 **${name}** -- ${players}/${maxP} online`);
    }
    return lines.length ? lines.join('\n') : 'No players online right now.';
  } catch (err) {
    console.error('AMP getOnlinePlayers error:', err.message);
    return 'Could not reach the AMP panel.';
  }
}

function rollDice(expr) {
  const match = (expr || 'd20').match(/^(\d*)d(\d+)([+-]\d+)?$/i);
  if (!match) return null;
  const count = parseInt(match[1] || '1');
  const sides = parseInt(match[2]);
  const mod = parseInt(match[3] || '0');
  if (count < 1 || count > 100 || sides < 2 || sides > 10000) return null;
  const rolls = Array.from({ length: count }, () => Math.floor(Math.random() * sides) + 1);
  const sum = rolls.reduce((a, b) => a + b, 0) + mod;
  const rollStr = rolls.length > 1 ? `[${rolls.join(', ')}]` : rolls[0].toString();
  const modStr = mod !== 0 ? (mod > 0 ? ` + ${mod}` : ` - ${Math.abs(mod)}`) : '';
  return `🎲 **${expr || 'd20'}** → ${rollStr}${modStr} = **${sum}**`;
}

async function lookupPokemonCard(query) {
  try {
    const res = await fetch(`https://api.pokemontcg.io/v2/cards?q=name:"${encodeURIComponent(query)}"&pageSize=3`, {
      headers: process.env.POKEMON_TCG_API_KEY ? { 'X-Api-Key': process.env.POKEMON_TCG_API_KEY } : {},
    });
    const data = await res.json();
    if (!data.data?.length) return `No cards found for "${query}".`;
    return data.data.map(card => `**${card.name}** -- ${card.set?.name ?? 'Unknown Set'} #${card.number ?? '?'} | ${card.rarity ?? 'Unknown rarity'}`).join('\n');
  } catch (err) {
    return 'Could not reach the Pokemon TCG API right now.';
  }
}

const EIGHT_BALL_RESPONSES = [
  'It is certain.','It is decidedly so.','Without a doubt.','Yes, definitely.',
  'You may rely on it.','As I see it, yes.','Most likely.','Outlook good.',
  'Yes.','Signs point to yes.','Reply hazy, try again.','Ask again later.',
  'Better not tell you now.','Cannot predict now.','Concentrate and ask again.',
  "Don't count on it.",'My reply is no.','My sources say no.',
  'Outlook not so good.','Very doubtful.',
];
function eightBall() {
  return `🎱 ${EIGHT_BALL_RESPONSES[Math.floor(Math.random() * EIGHT_BALL_RESPONSES.length)]}`;
}

const triviaActive = new Map();
async function fetchTriviaQuestion() {
  try {
    const res = await fetch('https://opentdb.com/api.php?amount=1&type=multiple');
    const data = await res.json();
    if (!data.results?.length) return null;
    const q = data.results[0];
    const decode = (str) => str.replace(/&amp;/g,'&').replace(/&quot;/g,'"').replace(/&#039;/g,"'").replace(/&lt;/g,'<').replace(/&gt;/g,'>');
    return { question: decode(q.question), answer: decode(q.correct_answer), category: decode(q.category), difficulty: q.difficulty };
  } catch { return null; }
}
function addTriviaScore(userId, username) {
  db.prepare(`INSERT INTO trivia_scores (user_id, username, score, updated_at) VALUES (?, ?, 1, strftime('%s', 'now')) ON CONFLICT(user_id) DO UPDATE SET score = score + 1, username = excluded.username, updated_at = excluded.updated_at`).run(userId, username);
}
function getTriviaLeaderboard() {
  return db.prepare('SELECT username, score FROM trivia_scores ORDER BY score DESC LIMIT 10').all();
}

async function lookupManga(query) {
  try {
    const res = await fetch(`https://api.jikan.moe/v4/manga?q=${encodeURIComponent(query)}&limit=3`);
    const data = await res.json();
    if (!data.data?.length) return `No manga found for "${query}".`;
    return data.data.map(m => {
      const status = m.status ?? 'Unknown';
      const score = m.score ? `⭐ ${m.score}` : 'No score';
      const volumes = m.volumes ? `${m.volumes} vols` : 'Ongoing';
      return `📖 **${m.title}** -- ${status} | ${volumes} | ${score}\n> ${(m.synopsis ?? 'No description available.').slice(0, 120)}...`;
    }).join('\n\n');
  } catch { return 'Could not reach the manga API right now.'; }
}

async function identifyImage(imageUrl, mimeType) {
  try {
    const res = await fetch(imageUrl);
    const buffer = await res.arrayBuffer();
    const base64 = Buffer.from(buffer).toString('base64');
    const response = await anthropic.messages.create({
      model: 'claude-haiku-4-5',
      max_tokens: 512,
      messages: [{
        role: 'user',
        content: [
          {
            type: 'image',
            source: { type: 'base64', media_type: mimeType, data: base64 }
          },
          {
            type: 'text',
            text: 'Look at this image. If it is a Pokemon TCG card, respond with EXACTLY: POKEMON_CARD: <card name> <set name if visible>. If it is manga, anime, or any illustrated/animated character or scene, respond with EXACTLY: MANGA_ANIME: <title or character name>. If neither, respond with EXACTLY: UNKNOWN. Nothing else.'
          }
        ]
      }]
    });
    return response.content[0]?.text?.trim() ?? 'UNKNOWN';
  } catch (err) {
    console.error('Image identify error:', err.message);
    return 'UNKNOWN';
  }
}

async function handleImage(message) {
  const image = message.attachments.find(a => a.contentType?.startsWith('image/'));
  if (!image) return false;
  const isMentioned = message.mentions.has(client.user);
  const isAIChannel = message.channel.id === AI_CHANNEL_ID;
  if (!isMentioned && !isAIChannel && !message.content.toLowerCase().includes('!identify')) return false;
  await message.channel.sendTyping();
  const result = await identifyImage(image.url, image.contentType);
  if (result.startsWith('POKEMON_CARD:')) {
    const query = result.replace('POKEMON_CARD:', '').trim();
    const cardInfo = await lookupPokemonCard(query.split(' ')[0]);
    await message.reply(`🃏 Detected Pokemon card: **${query}**

${cardInfo}`);
  } else if (result.startsWith('MANGA_ANIME:')) {
    const query = result.replace('MANGA_ANIME:', '').trim();
    const mangaInfo = await lookupManga(query);
    await message.reply(`🎌 Detected: **${query}**

${mangaInfo}`);
  } else {
    await message.reply("I couldn't identify that image as a Pokemon card or manga/anime.");
  }
  return true;
}


async function getPlayerStats(playerName) {
  const url = `https://stats.playtsc.com/api.php?player=${encodeURIComponent(playerName)}`;
  const res = await fetch(url);
  if (!res.ok) return null;
  const d = await res.json();
  if (d.error) return null;

  function fmtTime(ms) {
    if (!ms) return '0h 0m';
    // CMI stores in milliseconds
    const h = Math.floor(ms / 3600000);
    const m = Math.floor((ms % 3600000) / 60000);
    return `${h}h ${m}m`;
  }
  function fmtSeconds(s) {
    if (!s) return '0h 0m';
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return `${h}h ${m}m`;
  }
  function fmtDate(ts) {
    if (!ts) return 'Never';
    return new Date(ts).toLocaleDateString('en-IE', { day:'numeric', month:'short', year:'numeric' });
  }
  function fmtMoney(n) {
    return '$' + parseFloat(n).toLocaleString('en-IE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  // Hit the stats page to ensure cache is warm
  const pageUrl = `https://stats.playtsc.com/${playerName}`;
  await fetch(pageUrl).catch(() => {});

  return {
    name: d.name,
    rank: d.rank || 'Unknown',
    cardUrl: `https://stats.playtsc.com/${playerName}?ts=${Date.now()}`,
    url: pageUrl,
    stats: {
      'Balance':          fmtMoney(d.balance),
      'Playtime':         fmtTime(d.playtime),
      'First Played':     d.first_played ? fmtDate(d.first_played) : 'Unknown',
      'Last Seen':        d.last_seen ? fmtDate(d.last_seen) : (d.last_login ? fmtDate(d.last_login) : 'Never'),
      'Deaths':           String(d.deaths),
      'Mob Kills':        String(d.mob_kills),
      'Blocks Mined':     String(d.blocks_mined),
      'Items Crafted':    String(d.items_crafted),
      'Items Enchanted':  String(d.items_enchanted),
      'Damage Dealt':     String(d.damage_dealt),
      'Damage Taken':     String(d.damage_taken),
      'Villager Trades':  String(d.villager_trades),
    },
  };
}

async function handleCommand(message, input) {
  const parts = input.trim().split(/\s+/);
  const cmd = parts[0].toLowerCase();
  const args = parts.slice(1);

  switch (cmd) {
    case '!clear':
      clearHistory(message.channel.id);
      await message.reply('🗑️ Channel history cleared.');
      return true;
    case '!status':
      await message.channel.sendTyping();
      await message.reply('**TSC Server Status**\n' + await getServerStatus());
      return true;
    case '!online':
      await message.channel.sendTyping();
      await message.reply('**Currently Online**\n' + await getOnlinePlayers());
      return true;
    case '!roll': {
      const result = rollDice(args[0] || 'd20');
      await message.reply(result || 'Invalid dice. Try `!roll d20`, `!roll 2d6`, or `!roll 1d8+3`.');
      return true;
    }
    case '!card':
      if (!args.length) { await message.reply('Usage: `!card <n>` e.g. `!card Charizard`'); return true; }
      await message.channel.sendTyping();
      await message.reply(await lookupPokemonCard(args.join(' ')));
      return true;
    case '!8ball':
      if (!args.length) { await message.reply('Ask a question! e.g. `!8ball Will I win today?`'); return true; }
      await message.reply(eightBall());
      return true;
    case '!trivia': {
      if (args[0] === 'leaderboard' || args[0] === 'lb') {
        const lb = getTriviaLeaderboard();
        if (!lb.length) { await message.reply('No trivia scores yet!'); return true; }
        await message.reply(`🏆 **Trivia Leaderboard**\n${lb.map((r, i) => `${i + 1}. **${r.username}** -- ${r.score} pts`).join('\n')}`);
        return true;
      }
      if (triviaActive.has(message.channel.id)) {
        await message.reply(`⏳ A trivia question is already active!\n\n**${triviaActive.get(message.channel.id).question}**`);
        return true;
      }
      await message.channel.sendTyping();
      const q = await fetchTriviaQuestion();
      if (!q) { await message.reply('Could not fetch a trivia question right now. Try again!'); return true; }
      triviaActive.set(message.channel.id, { question: q.question, answer: q.answer.toLowerCase(), expiresAt: Date.now() + 30000 });
      await message.reply(`❓ **Trivia** | ${q.category} | ${q.difficulty}\n\n**${q.question}**\n\n_You have 30 seconds to answer!_`);
      setTimeout(() => {
        if (triviaActive.has(message.channel.id)) {
          triviaActive.delete(message.channel.id);
          message.channel.send(`⏰ Time's up! The answer was **${q.answer}**.`).catch(() => {});
        }
      }, 30000);
      return true;
    }
    case '!manga':
      if (!args.length) { await message.reply('Usage: `!manga <title>` e.g. `!manga Fairy Tail`'); return true; }
      await message.channel.sendTyping();
      await message.reply(await lookupManga(args.join(' ')));
      return true;
    case '!help':
      await message.reply(
        '**TSC-Bot Commands**\n' +
        '`!status` -- TSC game server status\n' +
        '`!online` -- Who is online right now\n' +
        '`!roll <expr>` -- Roll dice e.g. `!roll 2d6+3`\n' +
        '`!card <n>` -- Pokemon TCG card lookup\n' +
        '`!8ball <question>` -- Ask the magic 8 ball\n' +
        '`!trivia` -- Answer a trivia question\n' +
        '`!trivia leaderboard` -- Trivia leaderboard\n' +
        '`!manga <title>` -- Look up a manga\n' +
        '`!clear` -- Wipe this channel\'s AI history\n' +
        '`!help` -- Show this message\n\n' +
        `Chat in <#${AI_CHANNEL_ID}> or mention me anywhere to talk to the AI.`
      );
      return true;
    case '!stats': {
      if (!args.length) {
        await message.reply('Usage: `!stats <playername>`');
        return true;
      }
      await message.channel.sendTyping();
      const data = await getPlayerStats(args[0]).catch(() => null);
      if (!data) {
        await message.reply(`Could not find stats for **${args[0]}**. Check the name and try again.`);
        return true;
      }
      const embed = {
        image: { url: data.cardUrl },
      };
      await message.reply({ embeds: [embed] });
      return true;
    }
    default:
      return false;
  }
}

function checkTriviaAnswer(message) {
  const session = triviaActive.get(message.channel.id);
  if (!session) return false;
  if (Date.now() > session.expiresAt) { triviaActive.delete(message.channel.id); return false; }
  const guess = message.content.trim().toLowerCase();
  if (guess === session.answer || (session.answer.includes(guess) && guess.length > 3)) {
    triviaActive.delete(message.channel.id);
    addTriviaScore(message.author.id, message.author.username);
    const scores = db.prepare('SELECT score FROM trivia_scores WHERE user_id = ?').get(message.author.id);
    message.reply(`✅ Correct, **${message.author.username}**! The answer was **${session.answer}**. You now have **${scores?.score ?? 1}** points.`).catch(() => {});
    return true;
  }
  return false;
}

let smpKnowledge = '';
try { smpKnowledge = readFileSync('./smp-knowledge.md', 'utf8'); } catch {}

const SYSTEM_PROMPT = `You are TSC-Bot, the AI assistant for The Streaming Collective (TSC) -- a gaming community run by Eoin (Unger). You're knowledgeable about TSC's game servers (Minecraft SMP, Modded Minecraft, Palworld, 7 Days to Die, Satisfactory, V Rising), the community Discord, and gaming in general. You're friendly, direct, and a bit casual. You don't over-explain things.
${smpKnowledge ? `\nSMP Knowledge:\n${smpKnowledge}` : ''}`;

async function getAIResponse(channelId, userMessage, member) {
  const role = getHighestStaffRole(member);
  const fullMsg = role ? `[${role}] ${userMessage}` : userMessage;
  addToHistory(channelId, 'user', fullMsg);
  const messages = getHistory(channelId).map(h => ({ role: h.role, content: h.content }));
  const response = await anthropic.messages.create({
    model: 'claude-haiku-4-5',
    max_tokens: 1024,
    system: SYSTEM_PROMPT,
    messages,
  });
  const reply = response.content[0]?.text ?? 'Sorry, I had trouble with that.';
  addToHistory(channelId, 'assistant', reply);
  return reply;
}

client.once('ready', () => console.log(`TSC-Bot online as ${client.user.tag}`));

client.on('messageCreate', async (message) => {
  if (message.author.bot) return;
  if (IGNORED_CHANNEL_IDS.has(message.channel.id)) return;

  if (triviaActive.has(message.channel.id) && !message.content.startsWith('!')) {
    const answered = checkTriviaAnswer(message);
    if (answered) return;
  }

  if (message.attachments.size > 0) {
    const handled = await handleImage(message);
    if (handled) return;
  }

  const isMentioned = message.mentions.has(client.user);
  const isAIChannel = message.channel.id === AI_CHANNEL_ID;
  const isCommand = message.content.replace(`<@${client.user.id}>`, '').trim().startsWith('!');

  if (isCommand) {
    const content = message.content.replace(`<@${client.user.id}>`, '').trim();
    const handled = await handleCommand(message, content);
    if (handled) return;
  }

  if (!isAIChannel) return;

  if (isRateLimited(message.author.id)) {
    await message.reply(`Easy there -- you can send ${RATE_LIMIT_MAX} messages every ${RATE_LIMIT_WINDOW} seconds.`);
    return;
  }

  const userMessage = message.content.replace(`<@${client.user.id}>`, '').trim();
  if (!userMessage) return;

  try {
    await message.channel.sendTyping();
    const reply = await getAIResponse(message.channel.id, userMessage, message.member);
    const chunks = reply.match(/[\s\S]{1,2000}/gs) || [];
    for (const chunk of chunks) await message.channel.send(chunk);
  } catch (err) {
    console.error('AI error:', err);
    await message.reply('Something went wrong. Try again in a sec.');
  }
});

client.login(process.env.DISCORD_TOKEN);
