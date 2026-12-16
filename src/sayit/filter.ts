/**
 * Say It is for kind words only. This is a first line of defence, not a
 * guarantee: recipients can still delete, block and report.
 */

/** Words and phrases that are never kind here (English and Nigerian Pidgin/Yoruba). */
const UNKIND = [
    // insults
    'idiot', 'stupid', 'dumb', 'fool', 'foolish', 'moron', 'loser', 'ugly', 'useless', 'worthless', 'pathetic', 'retard', 'retarded',
    'bastard', 'bitch', 'slut', 'whore', 'skank', 'mumu', 'olodo', 'werey', 'ode', 'ashawo', 'oloshi', 'mugu', 'ewu',
    'shut up', 'i hate you', 'hate you', 'nobody likes you', 'nobody loves you', 'you are nothing', 'waste of space',
    // threats and self-harm
    'kill yourself', 'kys', 'go and die', 'go die', 'you should die', 'i will kill', 'kill you', 'hurt you', 'beat you', 'deal with you',
    // sexual and profane
    'rape', 'fuck', 'fucking', 'shit', 'dick', 'pussy', 'cunt', 'asshole', 'nude', 'nudes', 'naked', 'sex', 'sexy', 'boobs', 'send pics',
];

const LEET: Record<string, string> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', $: 's', '!': 'i' };

const normalise = (s: string) =>
    s
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[̀-ͯ]/g, '')
        .replace(/[013457@$!]/g, (c) => LEET[c] ?? c)
        .replace(/[^a-z\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

/** "fuuuck" and "stuuupid" become "fuck" and "stupid". */
const squash = (s: string) => s.replace(/([a-z])\1+/g, '$1');

const has = (text: string, phrase: string) => new RegExp(`(^| )${phrase.replace(/ /g, ' ')}( |$)`).test(text);

const CONTACT = [
    /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i, // email
    /\b(https?:\/\/|www\.)\S+/i, // link
    /\b[a-z0-9-]+\.(com|net|org|ng|io|me|co|app|link|ly)\b/i, // bare domain
    /(^|\s)@[a-z0-9_.]{3,}/i, // social handle
    /(\+?\d[\s().-]*){7,}/, // phone number
];

export type FilterResult = { ok: true } | { ok: false; reason: 'empty' | 'unkind' | 'contact'; message: string };

export const checkMessage = (raw: string): FilterResult => {
    const text = raw.trim();
    if (text.replace(/\s/g, '').length < 2) return { ok: false, reason: 'empty', message: 'Write a little more first.' };
    if (CONTACT.some((r) => r.test(text))) {
        return {
            ok: false,
            reason: 'contact',
            message: "For everyone's safety, messages can't include phone numbers, emails, links or usernames.",
        };
    }
    const plain = normalise(text);
    const squashed = squash(plain);
    if (UNKIND.some((w) => has(plain, w) || has(squashed, squash(w)))) {
        return { ok: false, reason: 'unkind', message: 'Say It is for kind words only. Please rephrase your message.' };
    }
    return { ok: true };
};
