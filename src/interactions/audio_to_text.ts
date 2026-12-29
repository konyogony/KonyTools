import Bun from 'bun';
import consola from 'consola';
import {
    ApplicationCommandType,
    ApplicationIntegrationType,
    ContextMenuCommandBuilder,
    InteractionContextType,
    MessageContextMenuCommandInteraction,
    MessageFlags,
    TextDisplayBuilder,
} from 'discord.js';
import ky from 'ky';
import { admins } from '@/utils';

const cooldowns = new Map<string, number>();

export const options = new ContextMenuCommandBuilder()
    .setName('audio_to_text')
    .setType(ApplicationCommandType.Message)
    .setIntegrationTypes(ApplicationIntegrationType.UserInstall)
    .setContexts([InteractionContextType.BotDM, InteractionContextType.Guild, InteractionContextType.PrivateChannel]);

export const run = async (interaction: MessageContextMenuCommandInteraction) => {
    const audio = interaction.targetMessage.attachments.find((a) => a.contentType?.startsWith('audio/'));

    if (!audio) {
        const noAudio = new TextDisplayBuilder().setContent('No audio file found in that message');

        return interaction.reply({
            components: [noAudio],
            flags:
                (interaction.context !== InteractionContextType.BotDM ? MessageFlags.Ephemeral : 0) |
                MessageFlags.IsComponentsV2,
        });
    }

    const isAdmin = Object.values(admins).includes(interaction.user.id);

    if (!isAdmin && audio.duration !== null && audio.duration > 180) {
        const long = new TextDisplayBuilder().setContent('Audio is too long');

        return interaction.reply({
            components: [long],
            flags:
                (interaction.context !== InteractionContextType.BotDM ? MessageFlags.Ephemeral : 0) |
                MessageFlags.IsComponentsV2,
        });
    }

    if (!isAdmin) {
        const now = Date.now();
        const lastUsed = cooldowns.get(interaction.user.id);

        if (lastUsed && now - lastUsed < 60_000) {
            const cooldown = new TextDisplayBuilder().setContent(
                `You are on cooldown. Try again in ${Math.ceil((60_000 - (now - lastUsed)) / 1000)}s`,
            );

            return interaction.reply({
                components: [cooldown],
                flags:
                    (interaction.context !== InteractionContextType.BotDM ? MessageFlags.Ephemeral : 0) |
                    MessageFlags.IsComponentsV2,
            });
        }

        cooldowns.set(interaction.user.id, now);
        setTimeout(() => {
            if (cooldowns.get(interaction.user.id) === now) cooldowns.delete(interaction.user.id);
        }, 60_000).unref();
    }

    consola.info(`audio_to_text: ${interaction.user.tag} transcribing ${audio.name}`);
    await interaction.deferReply();

    const startedAt = performance.now();
    const response = await ky.post(
        `https://api.cloudflare.com/client/v4/accounts/${Bun.env.CLOUDFLARE_ACCOUNT_ID}/ai/run`,
        {
            headers: { Authorization: `Bearer ${Bun.env.CLOUDFLARE_API_KEY}` },
            json: {
                model: 'elevenlabs/scribe-v3',
                input: {
                    source_url: audio.url,
                    diarize: true,
                    tag_audio_events: true,
                    keyterms: ['ало', 'блять'],
                },
            },
            timeout: 60000,
            throwHttpErrors: false,
        },
    );

    if (!response.ok) {
        consola.error(`audio_to_text: ${await response.text()}`);

        const failed = new TextDisplayBuilder().setContent('Failed to transcribe audio');

        return interaction.editReply({
            components: [failed],
            flags: MessageFlags.IsComponentsV2,
        });
    }

    const {
        result: { result },
    } = await response.json<{
        result: {
            result: {
                text: string;
                words: {
                    text: string;
                    type: 'word' | 'spacing' | 'audio_event';
                    speaker_id?: string | null;
                }[];
            };
        };
    }>();

    consola.info('audio_to_text: transcription complete');

    const turns: { speaker: string | null; text: string }[] = [];
    for (const word of result.words) {
        const current = turns.at(-1);

        if (!current || (word.speaker_id && current.speaker && word.speaker_id !== current.speaker)) {
            turns.push({ speaker: word.speaker_id ?? null, text: word.text });
            continue;
        }

        if (word.speaker_id && !current.speaker) {
            current.speaker = word.speaker_id;
        }

        current.text += word.text;
    }

    const speakers = new Set(result.words.map((word) => word.speaker_id).filter(Boolean)).size > 1;
    const lines: string[] = [];
    for (const turn of turns) {
        const text = turn.text
            .replace(
                /\[(shouting|screaming|whispering|whisper|singing)\]\s*([^.!?[\n]+[.!?]?)/gi,
                (_match, event: string, speech: string) => {
                    const body = speech.trim();

                    if (event === 'singing') return `♪ ${body} ♪`;
                    if (event === 'shouting' || event === 'screaming') return `**${body.toUpperCase()}**`;

                    return `*${body}*`;
                },
            )
            .replace(/\[([^\]]+)\]/g, (_match, event: string) => (event === 'music' ? '🎵' : `*[${event}]*`))
            .replace(/[ \t]+/g, ' ')
            .trim();

        if (!text) continue;

        if (!speakers || !turn.speaker) {
            lines.push(text);
            continue;
        }

        lines.push(
            `**${turn.speaker.replace(/^speaker_(\d+)$/i, (_match, id: string) => `Speaker ${Number(id) + 1}`)}:** ${text}`,
        );
    }

    const transcription = new TextDisplayBuilder().setContent(
        [
            '**Transcription:**',
            lines.join('\n') || result.text,
            `-# generated in ${((performance.now() - startedAt) / 1000).toFixed(4)}s`,
        ].join('\n'),
    );

    return interaction.editReply({
        components: [transcription],
        flags: MessageFlags.IsComponentsV2,
    });
};
