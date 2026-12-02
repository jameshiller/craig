import { AutocompleteContext, ChannelType, CommandContext, CommandOptionType, SlashCreator } from 'slash-create';

import GeneralCommand from '../slashCommand.js';
import { CampaignRecord, canActOnThreads, scribe, ScribeApiError, ThreadRow } from '../modules/scribeClient.js';

/**
 * /campaign - link a voice channel, a text channel and a campaign together.
 *
 * This is a local patch on top of Craig: the registry itself lives in scribe
 * (NFS JSON + audit log), so Craig only needs to be able to talk to scribe's
 * internal API. Linking a campaign also arms Craig's auto-record on that voice
 * channel, so joining it starts a recording and the pipeline picks it up.
 */

const EMBED_COLOR = 0x8a5cf6;

function fmtChannels(camp: CampaignRecord): string {
  const voice = camp.voice_channel_id ? `<#${camp.voice_channel_id}>` : '*not linked*';
  const text = camp.text_channel_id ? `<#${camp.text_channel_id}>` : '*not linked*';
  return `**voice** ${voice}\n**text** ${text}`;
}

/**
 * Discord rejects an embed whose field value exceeds 1024 chars (or is empty),
 * with a 50035 Invalid Form Body that fails the whole response - and the bible
 * brief grows with every session, so `/campaign show` died permanently on
 * established campaigns (issue #5). Clamp every field; prefer cutting the Bible
 * brief at a line boundary so the ellipsis never lands mid-sentence.
 */
function clampField(value: string, max = 1024): string {
  const v = value.trim();
  if (!v) return '*empty*';
  if (v.length <= max) return v;
  const lineCut = v.lastIndexOf('\n', max - 2);
  const head = lineCut > max / 2 ? v.slice(0, lineCut) : v.slice(0, max - 1);
  return head.trimEnd() + '…';
}

function campaignEmbed(camp: CampaignRecord) {
  const players = Object.entries(camp.players)
    .map(([id, p]) => {
      const who = p.role === 'gm' ? '**GM**' : p.character ? `as **${p.character}**` : '*no character yet*';
      const notes = p.notes ? ` - ${p.notes}` : '';
      return `<@${id}> (${p.player}) - ${who}${notes}`;
    })
    .join('\n');

  const bible = camp.bible?.session_count
    ? `**${camp.bible.session_count}** session(s), last \`${camp.bible.last_session}\`\n${camp.bible.brief}`
    : 'No sessions recorded yet.';

  return {
    title: `${camp.name} (${camp.slug})`,
    color: EMBED_COLOR,
    fields: [
      { name: 'System', value: clampField(camp.system || '*unspecified*'), inline: true },
      { name: 'Setting', value: clampField(camp.setting || '*unspecified*'), inline: true },
      { name: 'Channels', value: clampField(fmtChannels(camp)), inline: false },
      { name: 'Players', value: clampField(players || '*none declared*'), inline: false },
      { name: 'Glossary', value: clampField(camp.glossary.length ? camp.glossary.join(', ') : '*empty*'), inline: false },
      { name: 'Bible', value: clampField(bible), inline: false }
    ],
    footer: { text: 'scribe' }
  };
}

function openThreadsEmbed(camp: CampaignRecord, threads: ThreadRow[]) {
  const majors = threads.filter((t) => t.importance === 'major').map((t) => t.text);
  const minors = threads.filter((t) => t.importance === 'minor').map((t) => t.text);
  return {
    title: `Threads — ${camp.name} (${camp.slug})`,
    color: EMBED_COLOR,
    fields: [
      { name: `Major (${majors.length})`, value: clampField(majors.join('\n') || '*none open*'), inline: false },
      { name: `Minor (${minors.length})`, value: clampField(minors.join('\n') || '*none*'), inline: false }
    ],
    footer: { text: 'scribe' }
  };
}

function closedThreadsEmbed(camp: CampaignRecord, threads: ThreadRow[]) {
  const lines = threads.map((t) => `${t.text} — closed as \`${t.status === 'retired' ? 'retired' : 'resolved'}\``);
  return {
    title: `Closed threads — ${camp.name} (${camp.slug})`,
    color: EMBED_COLOR,
    fields: [{ name: `Recently closed (${lines.length})`, value: clampField(lines.join('\n') || '*none closed*'), inline: false }],
    footer: { text: 'scribe' }
  };
}

function errorResponse(err: unknown) {
  if (err instanceof ScribeApiError) {
    const hint =
      err.status === 503
        ? '\nscribe API is down - check `docker compose ps` on the scribe host.'
        : '';
    return { content: `:warning: ${err.message}${hint}`, ephemeral: true };
  }
  throw err;
}

export default class Campaign extends GeneralCommand {
  constructor(creator: SlashCreator) {
    super(creator, {
      name: 'campaign',
      description: 'Link a Discord voice/text channel pair to a scribe campaign.',
      deferEphemeral: true,
      dmPermission: false,
      options: [
        {
          type: CommandOptionType.SUB_COMMAND,
          name: 'create',
          description: 'Create a campaign.',
          options: [
            { type: CommandOptionType.STRING, name: 'name', description: 'Campaign name', required: true, max_length: 100 },
            { type: CommandOptionType.STRING, name: 'system', description: 'e.g. Pathfinder 2e', max_length: 60 },
            { type: CommandOptionType.STRING, name: 'setting', description: 'e.g. Golarion', max_length: 60 },
            { type: CommandOptionType.STRING, name: 'context', description: 'One-line background for the summarizer', max_length: 500 }
          ]
        },
        {
          type: CommandOptionType.SUB_COMMAND,
          name: 'link',
          description: 'Bind a voice channel and a text channel to a campaign.',
          options: [
            { type: CommandOptionType.STRING, name: 'campaign', description: 'Campaign slug (default: this channel\'s campaign)' },
            {
              type: CommandOptionType.CHANNEL,
              name: 'voice',
              description: 'Voice channel where sessions happen',
              channel_types: [ChannelType.GUILD_VOICE, ChannelType.GUILD_STAGE_VOICE]
            },
            {
              type: CommandOptionType.CHANNEL,
              name: 'text',
              description: 'Text channel where recaps are posted',
              channel_types: [ChannelType.GUILD_TEXT]
            },
            {
              type: CommandOptionType.BOOLEAN,
              name: 'autorecord',
              description: 'Start recording the moment someone joins voice (default: false - manual /join)'
            }
          ]
        },
        {
          type: CommandOptionType.SUB_COMMAND,
          name: 'unlink',
          description: 'Detach the channels from a campaign (data is kept).',
          options: [
            { type: CommandOptionType.STRING, name: 'campaign', description: 'Campaign slug (default: this channel\'s campaign)' }
          ]
        },
        {
          type: CommandOptionType.SUB_COMMAND,
          name: 'show',
          description: 'Show a campaign overview.',
          options: [
            { type: CommandOptionType.STRING, name: 'campaign', description: 'Campaign slug (default: this channel\'s campaign)' },
            { type: CommandOptionType.BOOLEAN, name: 'public', description: 'Post the overview to the channel for everyone (default: only you)' }
          ]
        },
        {
          type: CommandOptionType.SUB_COMMAND,
          name: 'list',
          description: 'List campaigns.'
        },
        {
          type: CommandOptionType.SUB_COMMAND,
          name: 'rename',
          description: 'Rename a campaign (the slug, and therefore the wiki path, is kept).',
          options: [
            { type: CommandOptionType.STRING, name: 'campaign', description: 'Campaign slug', required: true },
            { type: CommandOptionType.STRING, name: 'name', description: 'New name', required: true, max_length: 100 }
          ]
        },
        {
          type: CommandOptionType.SUB_COMMAND,
          name: 'delete',
          description: 'Archive a campaign (moved to _trash, never deleted).',
          options: [
            { type: CommandOptionType.STRING, name: 'campaign', description: 'Campaign slug', required: true },
            { type: CommandOptionType.BOOLEAN, name: 'confirm', description: 'Must be true', required: true }
          ]
        },
        {
          type: CommandOptionType.SUB_COMMAND,
          name: 'glossary',
          description: 'Teach the summarizer a name it keeps getting wrong.',
          options: [
            { type: CommandOptionType.STRING, name: 'term', description: 'Correct spelling (omit to list the glossary and ASR prompt budget)', max_length: 100 },
            { type: CommandOptionType.STRING, name: 'campaign', description: 'Campaign slug (default: this channel\'s campaign)' },
            { type: CommandOptionType.BOOLEAN, name: 'remove', description: 'Remove the term instead of adding it' }
          ]
        },
        {
          type: CommandOptionType.SUB_COMMAND,
          name: 'threads',
          description: 'List open story threads (majors first).',
          options: [
            { type: CommandOptionType.STRING, name: 'campaign', description: "Campaign slug (default: this channel's campaign)" },
            { type: CommandOptionType.BOOLEAN, name: 'closed', description: 'List recently closed threads instead of open ones' }
          ]
        },
        {
          type: CommandOptionType.SUB_COMMAND_GROUP,
          name: 'thread',
          description: 'Close, reopen or re-rank one story thread.',
          options: [
            {
              type: CommandOptionType.SUB_COMMAND,
              name: 'close',
              description: 'Close a thread as resolved or retired.',
              options: [
                { type: CommandOptionType.STRING, name: 'thread', description: 'Thread to close', required: true, autocomplete: true },
                {
                  type: CommandOptionType.STRING,
                  name: 'how',
                  description: 'How to close it (default: resolved)',
                  choices: [
                    { name: 'resolved', value: 'resolved' },
                    { name: 'retired', value: 'retired' }
                  ]
                },
                { type: CommandOptionType.STRING, name: 'reason', description: 'Why it is being closed (up to 200 chars)', max_length: 200 },
                { type: CommandOptionType.STRING, name: 'campaign', description: "Campaign slug (default: this channel's campaign)" }
              ]
            },
            {
              type: CommandOptionType.SUB_COMMAND,
              name: 'reopen',
              description: 'Reopen a closed thread.',
              options: [
                { type: CommandOptionType.STRING, name: 'thread', description: 'Thread to reopen', required: true, autocomplete: true },
                { type: CommandOptionType.STRING, name: 'campaign', description: "Campaign slug (default: this channel's campaign)" }
              ]
            },
            {
              type: CommandOptionType.SUB_COMMAND,
              name: 'rank',
              description: 'Promote or demote an open thread.',
              options: [
                { type: CommandOptionType.STRING, name: 'thread', description: 'Thread to re-rank', required: true, autocomplete: true },
                {
                  type: CommandOptionType.STRING,
                  name: 'level',
                  description: 'major or minor',
                  required: true,
                  choices: [
                    { name: 'major', value: 'major' },
                    { name: 'minor', value: 'minor' }
                  ]
                },
                { type: CommandOptionType.STRING, name: 'campaign', description: "Campaign slug (default: this channel's campaign)" }
              ]
            }
          ]
        }
      ]
    });
  }

  /** Campaign whose voice or text channel is where this command was used. */
  async currentCampaign(ctx: CommandContext): Promise<CampaignRecord | null> {
    const { campaigns, default: fallback } = await scribe.listCampaigns();
    const here = campaigns.find((c) => c.voice_channel_id === ctx.channelID || c.text_channel_id === ctx.channelID);
    const slug = here?.slug ?? fallback;
    if (!slug) return null;
    return scribe.getCampaign(slug);
  }

  async resolve(ctx: CommandContext, slug?: string): Promise<CampaignRecord | null> {
    if (slug) return scribe.getCampaign(slug.trim().toLowerCase());
    return this.currentCampaign(ctx);
  }

  /** Display text for a thread id, read fresh so the reply always shows current text. */
  private async threadText(slug: string, id: string): Promise<string> {
    const rows = await scribe.listThreads(slug, 'all');
    return rows.find((r) => r.id === id)?.text ?? id;
  }

  /** Same lookup as resolve(), but usable from an autocomplete context (channel-only). */
  private async resolveForAutocomplete(ctx: { channelID: string }, slug?: string): Promise<CampaignRecord | null> {
    if (slug) return scribe.getCampaign(slug.trim().toLowerCase());
    const { campaigns, default: fallback } = await scribe.listCampaigns();
    const here = campaigns.find((c) => c.voice_channel_id === ctx.channelID || c.text_channel_id === ctx.channelID);
    const target = here?.slug ?? fallback;
    if (!target) return null;
    return scribe.getCampaign(target);
  }

  /**
   * Autocomplete for the `thread` option on close / reopen / rank: open threads for
   * close and rank, recently closed ones for reopen. Name is the text clamped to 100,
   * value is the id. Reads only - the close/reopen/rank permission gate is in run().
   */
  async autocomplete(ctx: AutocompleteContext) {
    const action = ctx.subcommands[1];
    if (ctx.focused !== 'thread' || !action) return [];
    const t = ctx.options.thread[action];
    const query = ((t?.thread as string) ?? '').trim().toLowerCase();
    try {
      const camp = await this.resolveForAutocomplete(ctx, t?.campaign as string | undefined);
      if (!camp) return [];
      const rows = await scribe.listThreads(camp.slug, action === 'reopen' ? 'closed' : 'open');
      const matching = query ? rows.filter((r) => r.text.toLowerCase().includes(query)) : rows;
      return matching.slice(0, 25).map((r) => ({ name: r.text.slice(0, 100) || r.id, value: r.id }));
    } catch {
      return [];
    }
  }

  async run(ctx: CommandContext) {
    if (!ctx.guildID) return { content: 'This command only works in a server.', ephemeral: true };

    const isAdmin = !!ctx.member?.permissions.has('MANAGE_GUILD');
    const actor = ctx.user.id;
    const sub = ctx.subcommands[0];

    try {
      switch (sub) {
        case 'create': {
          if (!isAdmin) return { content: 'Only server managers can create campaigns.', ephemeral: true };
          const camp = await scribe.createCampaign({
            name: ctx.options.create.name as string,
            system: (ctx.options.create.system as string) ?? '',
            setting: (ctx.options.create.setting as string) ?? '',
            context: (ctx.options.create.context as string) ?? '',
            actor
          });
          return {
            content: `Created **${camp.name}**. Next: \`/campaign link\` in the voice channel, then \`/character set\` for each player.`,
            embeds: [campaignEmbed(camp)],
            ephemeral: true
          };
        }

        case 'link': {
          const camp = await this.resolve(ctx, ctx.options.link.campaign as string | undefined);
          if (!camp) return { content: 'No campaign to link. Create one first with `/campaign create`.', ephemeral: true };
          if (!isAdmin && !(camp.gm_ids ?? []).includes(actor))
            return { content: `Only a GM of **${camp.name}** or a server manager can link it.`, ephemeral: true };

          const voice = ctx.options.link.voice as string | undefined;
          const text = ctx.options.link.text as string | undefined;
          if (!voice && !text) return { content: 'Give me a `voice` channel, a `text` channel, or both.', ephemeral: true };

          const linked = await scribe.link(camp.slug, { voice, text, actor });

          // Recording is manual by default: tables usually want a pre-session warm-up
          // that should never reach the transcript. `autorecord: true` opts back in.
          const armAuto = (ctx.options.link.autorecord as boolean | undefined) ?? false;
          let autoNote = '';
          if (linked.voice) {
            const row = await this.db
              .selectFrom('AutoRecord')
              .selectAll()
              .where('guildId', '=', ctx.guildID!)
              .where('clientId', '=', this.client.bot.user.id)
              .where('channelId', '=', linked.voice)
              .executeTakeFirst();
            if (armAuto) {
              await this.autoRecord.upsert({
                guildId: ctx.guildID,
                channelId: linked.voice,
                userId: actor,
                postChannelId: null,
                minimum: 1,
                triggerUsers: [],
                triggerRoles: []
              });
              autoNote = `\nAuto-record is armed on <#${linked.voice}> - joining it starts a recording.`;
            } else {
              // Actively disarm, so a row left by Craig's own /autorecord cannot
              // start capturing the warm-up.
              if (row) await this.autoRecord.delete(row);
              autoNote = `\nRecording is manual - run \`/join\` in <#${linked.text ?? linked.voice}> when you want capture to start.`;
            }
          }

          return {
            content: `Linked **${camp.name}**.\n**voice** ${linked.voice ? `<#${linked.voice}>` : '*none*'}\n**text** ${
              linked.text ? `<#${linked.text}>` : '*none*'
            }${autoNote}`,
            ephemeral: true
          };
        }

        case 'unlink': {
          const camp = await this.resolve(ctx, ctx.options.unlink.campaign as string | undefined);
          if (!camp) return { content: 'No campaign found for this channel.', ephemeral: true };
          if (!isAdmin && !(camp.gm_ids ?? []).includes(actor))
            return { content: `Only a GM of **${camp.name}** or a server manager can unlink it.`, ephemeral: true };

          const previousVoice = camp.voice_channel_id;
          await scribe.link(camp.slug, { voice: '', text: '', actor });
          if (previousVoice) {
            const row = await this.db
              .selectFrom('AutoRecord')
              .selectAll()
              .where('guildId', '=', ctx.guildID!)
              .where('clientId', '=', this.client.bot.user.id)
              .where('channelId', '=', previousVoice)
              .executeTakeFirst();
            if (row) await this.autoRecord.delete(row);
          }
          return { content: `Unlinked **${camp.name}**. Recordings and wiki are untouched.`, ephemeral: true };
        }

        case 'show': {
          const camp = await this.resolve(ctx, ctx.options.show.campaign as string | undefined);
          if (!camp) return { content: 'No campaign found for this channel.', ephemeral: true };
          // /campaign show public:true shares the embed with the whole channel
          // (GM's call - the brief is table-canon only, but still a spoiler surface).
          const isPublic = (ctx.options.show.public as boolean | undefined) ?? false;
          return { embeds: [campaignEmbed(camp)], ephemeral: !isPublic };
        }

        case 'list': {
          const { campaigns, default: fallback } = await scribe.listCampaigns();
          if (!campaigns.length) return { content: 'No campaigns yet. Start with `/campaign create`.', ephemeral: true };
          const lines = campaigns.map((c) => {
            const mark = c.slug === fallback ? ' (default)' : '';
            const voice = c.voice_channel_id ? `<#${c.voice_channel_id}>` : '*no voice*';
            const text = c.text_channel_id ? `<#${c.text_channel_id}>` : '*no text*';
            return `**${c.name}** \`${c.slug}\`${mark} - ${voice} -> ${text} - ${c.player_count} player(s), ${c.sessions} session(s)`;
          });
          return { embeds: [{ title: 'Campaigns', description: lines.join('\n'), color: EMBED_COLOR }], ephemeral: true };
        }

        case 'rename': {
          const slug = (ctx.options.rename.campaign as string).trim().toLowerCase();
          const existing = await scribe.getCampaign(slug);
          if (!isAdmin && !(existing.gm_ids ?? []).includes(actor))
            return { content: `Only a GM of **${existing.name}** or a server manager can rename it.`, ephemeral: true };
          const camp = await scribe.renameCampaign(slug, { name: ctx.options.rename.name as string, actor });
          return { content: `Renamed to **${camp.name}** (slug \`${camp.slug}\` unchanged).`, ephemeral: true };
        }

        case 'delete': {
          const slug = (ctx.options.delete.campaign as string).trim().toLowerCase();
          const existing = await scribe.getCampaign(slug);
          if (!isAdmin && !(existing.gm_ids ?? []).includes(actor))
            return { content: `Only a GM of **${existing.name}** or a server manager can archive it.`, ephemeral: true };
          if (!(ctx.options.delete.confirm as boolean))
            return { content: 'Set `confirm: true` to archive this campaign.', ephemeral: true };
          const res = await scribe.deleteCampaign(slug, actor);
          return {
            content: `Archived **${existing.name}**${res.trash ? ` to \`${res.trash}\`` : ''}. Nothing was deleted permanently.`,
            ephemeral: true
          };
        }

        case 'glossary': {
          const camp = await this.resolve(ctx, ctx.options.glossary.campaign as string | undefined);
          if (!camp) return { content: 'No campaign found for this channel.', ephemeral: true };
          const term = ((ctx.options.glossary.term as string) ?? '').trim();

          // No term -> read-only view (issue #4): registry + learned terms plus the
          // ASR prompt budget, so a GM can see what actually reaches Whisper and what
          // the 600-char cap drops. Reads need no GM gate, unlike add/remove below.
          if (!term) {
            const g = await scribe.getGlossary(camp.slug);
            const list = (items: string[]) => clampField(items.length ? items.join(', ') : '*empty*');
            return {
              embeds: [{
                title: `Glossary — ${g.name} (${g.slug})`,
                color: EMBED_COLOR,
                fields: [
                  { name: `Registry (${g.registry.length})`, value: list(g.registry), inline: false },
                  { name: `Learned (${g.learned.length})`, value: list(g.learned), inline: false },
                  {
                    name: 'ASR prompt budget',
                    value: `${g.prompt_chars} / ${g.prompt_max} chars (~${g.tokens_est} of ~224 Whisper tokens)`,
                    inline: false
                  },
                  { name: 'Dropped by cap', value: list(g.dropped), inline: false }
                ],
                footer: { text: 'scribe' }
              }],
              ephemeral: true
            };
          }

          if (!isAdmin && !(camp.gm_ids ?? []).includes(actor))
            return { content: `Only a GM of **${camp.name}** or a server manager can edit its glossary.`, ephemeral: true };
          const remove = (ctx.options.glossary.remove as boolean | undefined) ?? false;
          const res = remove
            ? await scribe.removeGlossary(camp.slug, term, actor)
            : await scribe.addGlossary(camp.slug, term, actor);
          return {
            content: `${remove ? 'Removed' : 'Added'} \`${term}\` for **${camp.name}**. Glossary: ${
              res.glossary.join(', ') || '*empty*'
            }`,
            ephemeral: true
          };
        }

        case 'threads': {
          const camp = await this.resolve(ctx, ctx.options.threads.campaign as string | undefined);
          if (!camp) return { content: 'No campaign found for this channel.', ephemeral: true };
          const closed = (ctx.options.threads.closed as boolean | undefined) ?? false;
          const rows = await scribe.listThreads(camp.slug, closed ? 'closed' : 'open');
          return { embeds: [closed ? closedThreadsEmbed(camp, rows) : openThreadsEmbed(camp, rows)], ephemeral: true };
        }

        case 'thread': {
          const action = ctx.subcommands[1];
          const t = ctx.options.thread[action];
          const camp = await this.resolve(ctx, t.campaign as string | undefined);
          if (!camp) return { content: 'No campaign found for this channel.', ephemeral: true };
          if (!canActOnThreads(camp, actor, isAdmin))
            return { content: `Only a player, GM or server manager can use threads on **${camp.name}**.`, ephemeral: true };
          const id = t.thread as string;
          if (!id) return { content: 'Pick a thread to act on.', ephemeral: true };

          if (action === 'close') {
            const how = (t.how as 'resolved' | 'retired') ?? 'resolved';
            const reason = t.reason as string | undefined;
            await scribe.closeThread(camp.slug, id, { how, reason, actor });
            return { content: `Closed: ${clampField(await this.threadText(camp.slug, id))}`, ephemeral: true };
          }
          if (action === 'reopen') {
            await scribe.reopenThread(camp.slug, id, actor);
            return { content: `Reopened: ${clampField(await this.threadText(camp.slug, id))}`, ephemeral: true };
          }
          if (action === 'rank') {
            const level = t.level as 'major' | 'minor';
            await scribe.setThreadImportance(camp.slug, id, { importance: level, actor });
            const label = level === 'major' ? 'Now major' : 'Now minor';
            return { content: `${label}: ${clampField(await this.threadText(camp.slug, id))}`, ephemeral: true };
          }
          return { content: 'Unknown thread subcommand.', ephemeral: true };
        }

        default:
          return { content: 'Unknown subcommand.', ephemeral: true };
      }
    } catch (err) {
      return errorResponse(err);
    }
  }
}
