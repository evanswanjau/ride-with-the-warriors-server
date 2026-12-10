/** The public website, used in links and QR codes when no setting says otherwise. */
export const PUBLIC_SITE_URL = 'https://airbornefraternity.com/ride-with-the-warriors';

/** WEBSITE_URL (email and short links), else the public website. */
export const websiteUrl = (env: NodeJS.ProcessEnv = process.env) => env.WEBSITE_URL || PUBLIC_SITE_URL;

/** SITE_URL (bib QR codes), else WEBSITE_URL, else the public website. */
export const bibSiteUrl = (env: NodeJS.ProcessEnv = process.env) => env.SITE_URL || websiteUrl(env);
