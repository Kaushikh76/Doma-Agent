import 'dotenv/config';
import express, { Request, Response } from 'express';
import axios from 'axios';
import { v4 as uuidv4 } from 'uuid';
import OpenAI from 'openai';

// API Configuration
const DOMA_SUBGRAPH_ENDPOINT = 'https://api-testnet.doma.xyz/graphql';
const DOMA_API_KEY = process.env.DOMA_API_KEY;
const TWITTER_API_KEY = process.env.TWITTER_API_KEY;
const TWITTER_BASE_URL = 'https://api.twitterapi.io/twitter/tweet/advanced_search';
const DATAFORSEO_LOGIN = process.env.DATAFORSEO_LOGIN;
const DATAFORSEO_PASSWORD = process.env.DATAFORSEO_PASSWORD;
const DATAFORSEO_BASE_URL = 'https://api.dataforseo.com/v3';
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const PORT = process.env.PORT || 3000;

const app = express();
app.use(express.json());

// ============================================================================
// INTERFACES
// ============================================================================

// Doma Protocol Interfaces
interface ListingModel {
    id: string;
    price: string;
    orderbook: string;
    currency: { symbol: string };
    expiresAt: string;
}

interface NameListingModel {
    name: string;
    price: string;
    currency: { symbol: string };
}

interface TokenModel {
    tokenId: string;
    networkId: string;
    ownerAddress: string;
    listings: ListingModel[];
}

interface NameModel {
    name: string;
    expiresAt: string;
    eoi: boolean;
    tokens: TokenModel[];
}

interface TokenActivity {
    __typename: string;
    createdAt: string;
    payment?: { price: string };
    seller?: string;
    buyer?: string;
}

interface TldStat {
    tld: string;
    count: number;
    volume: number;
}

// Twitter/X Interfaces
interface Tweet {
    id: string;
    url?: string;
    text: string;
    createdAt: string;
    author: {
        userName: string;
        name: string;
    };
    likeCount: number;
    retweetCount: number;
    replyCount: number;
}

interface SearchResponse {
    tweets: Tweet[];
    has_next_page: boolean;
    next_cursor?: string;
}

// DataForSEO Interfaces
interface KeywordData {
    keyword: string;
    search_volume: number;
    cpc: number;
    competition: string;
    competition_index?: number;
}

interface RankedKeywordItem {
    keyword_data: {
        keyword: string;
        keyword_info: {
            search_volume: number;
        };
    };
    ranked_serp_element: {
        serp_item: {
            rank_absolute: number;
        };
    };
}

interface RelatedKeywordItem {
    keyword_data: {
        keyword: string;
        keyword_info: {
            search_volume: number;
            cpc: number;
        };
    };
}

interface DataForSEOResponse {
    tasks: Array<{
        result: any[];
        cost: number;
        status_code: number;
    }>;
}

// ============================================================================
// DOMA PROTOCOL SERVICE
// ============================================================================

class DomaService {
    private async querySubgraph<T>(query: string, variables: Record<string, any>): Promise<T> {
        if (!DOMA_API_KEY) {
            throw new Error("DOMA_API_KEY is not set in .env file");
        }

        const response = await fetch(DOMA_SUBGRAPH_ENDPOINT, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'Api-Key': DOMA_API_KEY,
            },
            body: JSON.stringify({ query, variables }),
        });

        if (!response.ok) {
            throw new Error(`API request failed with status ${response.status}`);
        }

        const jsonResponse: any = await response.json();
        if (jsonResponse.errors) {
            return jsonResponse as T;
        }
        return jsonResponse.data as T;
    }

    async getDomainInfo(domainName: string): Promise<NameModel | null> {
        const query = `
            query GetName($name: String!) {
                name(name: $name) {
                    name
                    expiresAt
                    eoi
                    tokens {
                        tokenId
                        networkId
                        ownerAddress
                        listings {
                            id
                            price
                            orderbook
                            currency { symbol }
                            expiresAt
                        }
                    }
                }
            }
        `;
        
        console.log(`[Doma] Querying domain: ${domainName}`);
        
        const response = await this.querySubgraph<{ name: NameModel | null, errors?: any[] }>(
            query, 
            { name: domainName }
        );
        
        if (response.errors?.some(e => e.extensions?.code === 'NOT_FOUND')) {
            console.log(`[Doma] Domain not found: ${domainName}`);
            return null;
        } else if (response.errors) {
            console.error(`[Doma] GraphQL Errors:`, response.errors);
            throw new Error(`GraphQL Errors: ${JSON.stringify(response.errors, null, 2)}`);
        }

        return response.name;
    }

    async getTradingActivities(tokenId: string): Promise<TokenActivity[]> {
        const query = `
            query GetTokenActivities($tokenId: String!, $take: Int) {
                tokenActivities(tokenId: $tokenId, take: $take) {
                    items {
                        __typename
                        ... on TokenMintedActivity { createdAt }
                        ... on TokenListedActivity {
                            createdAt
                            seller
                            payment { price }
                        }
                        ... on TokenPurchasedActivity {
                            createdAt
                            buyer
                            seller
                            payment { price }
                        }
                        ... on TokenListingCancelledActivity { createdAt }
                        ... on TokenBoughtOutActivity { createdAt }
                    }
                }
            }
        `;
        const data = await this.querySubgraph<{ tokenActivities: { items: TokenActivity[] } }>(
            query, 
            { tokenId, take: 20 }
        );
        
        return data.tokenActivities?.items || [];
    }

    async getTopTlds(limit: number = 100): Promise<TldStat[]> {
        const query = `
            query GetRecentListings($take: Int) {
                listings(take: $take) {
                    items {
                        name
                        price
                        currency {
                            symbol
                        }
                    }
                }
            }
        `;
        
        console.log(`[Doma] Fetching top TLDs from ${limit} listings`);
        
        try {
            const data = await this.querySubgraph<{ listings: { items: NameListingModel[] }, errors?: any[] }>(
                query, 
                { take: limit }
            );

            if ((data as any).errors) {
                console.error('[Doma] GraphQL errors in listings query:', (data as any).errors);
                return [];
            }

            if (!data.listings || !data.listings.items || data.listings.items.length === 0) {
                console.log('[Doma] No listings found for TLD analysis');
                return [];
            }

            console.log(`[Doma] Found ${data.listings.items.length} listings`);

            const stats = data.listings.items.reduce((acc, listing) => {
                const tldMatch = listing.name.match(/\.([^.]+)$/);
                if (!tldMatch) return acc;

                const tld = tldMatch[0];
                if (!acc[tld]) {
                    acc[tld] = { tld, count: 0, volume: 0 };
                }

                acc[tld].count++;
                if (listing.currency.symbol.toUpperCase() === 'ETH') {
                    acc[tld].volume += parseFloat(listing.price) / 1e18;
                }
               
                return acc;
            }, {} as Record<string, TldStat>);

            const result = Object.values(stats).sort((a, b) => b.volume - a.volume);
            console.log(`[Doma] Processed ${result.length} unique TLDs`);
            
            return result;
        } catch (error) {
            console.error('[Doma] Error fetching TLDs:', error);
            return [];
        }
    }
}

// ============================================================================
// X (TWITTER) SERVICE
// ============================================================================

class XService {
    async searchTweets(keyword: string, maxPages: number = 3): Promise<Tweet[]> {
        if (!TWITTER_API_KEY) {
            throw new Error("TWITTER_API_KEY is not set in .env file");
        }

        let allTweets: Tweet[] = [];
        let nextCursor: string | undefined = '';
        let pageCount = 0;
        
        const query = `${keyword} within_time:1h`;
        
        while (pageCount < maxPages) {
            const params: any = {
                query: query,
                queryType: 'Latest'
            };
            
            if (nextCursor && nextCursor !== '') {
                params.cursor = nextCursor;
            }
            
            try {
                const response = await axios.get<SearchResponse>(TWITTER_BASE_URL, {
                    headers: { 'X-API-Key': TWITTER_API_KEY },
                    params
                });
                
                if (response.data.tweets && response.data.tweets.length > 0) {
                    allTweets.push(...response.data.tweets);
                    pageCount++;
                } else {
                    break;
                }
                
                nextCursor = response.data.next_cursor;
                
                if (!nextCursor || !response.data.has_next_page) {
                    break;
                }
                
                await new Promise(resolve => setTimeout(resolve, 300));
                
            } catch (error) {
                if (axios.isAxiosError(error)) {
                    throw new Error(error.response?.data?.message || error.message);
                }
                break;
            }
        }
        
        return allTweets;
    }

    analyzeTrends(tweets: Tweet[]) {
        if (tweets.length === 0) {
            return null;
        }
        
        const now = new Date();
        const timestamps = tweets.map(t => new Date(t.createdAt));
        
        const oldestTweet = new Date(Math.min(...timestamps.map(d => d.getTime())));
        const newestTweet = new Date(Math.max(...timestamps.map(d => d.getTime())));
        
        const oldestMinutes = (now.getTime() - oldestTweet.getTime()) / (1000 * 60);
        const newestMinutes = (now.getTime() - newestTweet.getTime()) / (1000 * 60);
        const timeSpanMinutes = oldestMinutes - newestMinutes;
        
        const tweetsPerHourEstimate = timeSpanMinutes > 0 
            ? (tweets.length / timeSpanMinutes) * 60 
            : tweets.length;
        
        const totalLikes = tweets.reduce((sum, t) => sum + t.likeCount, 0);
        const totalRetweets = tweets.reduce((sum, t) => sum + t.retweetCount, 0);
        const totalReplies = tweets.reduce((sum, t) => sum + t.replyCount, 0);
        
        const hourlyMultiplier = timeSpanMinutes > 0 ? 60 / timeSpanMinutes : 1;
        
        return {
            totalTweets: tweets.length,
            timeSpanMinutes: parseFloat(timeSpanMinutes.toFixed(2)),
            estimatedTweetsPerHour: Math.round(tweetsPerHourEstimate),
            estimatedEngagement: {
                likesPerHour: Math.round(totalLikes * hourlyMultiplier),
                retweetsPerHour: Math.round(totalRetweets * hourlyMultiplier),
                repliesPerHour: Math.round(totalReplies * hourlyMultiplier),
                totalPerHour: Math.round((totalLikes + totalRetweets + totalReplies) * hourlyMultiplier)
            },
            averagePerTweet: {
                likes: parseFloat((totalLikes / tweets.length).toFixed(2)),
                retweets: parseFloat((totalRetweets / tweets.length).toFixed(2)),
                replies: parseFloat((totalReplies / tweets.length).toFixed(2))
            }
        };
    }

    getTopTweets(tweets: Tweet[], limit: number = 5) {
        const sorted = [...tweets].sort((a, b) => {
            const engA = a.likeCount + a.retweetCount + a.replyCount;
            const engB = b.likeCount + b.retweetCount + b.replyCount;
            return engB - engA;
        });
        
        return sorted.slice(0, limit).map(tweet => ({
            id: tweet.id,
            author: tweet.author.userName,
            authorName: tweet.author.name,
            text: tweet.text,
            createdAt: tweet.createdAt,
            engagement: {
                likes: tweet.likeCount,
                retweets: tweet.retweetCount,
                replies: tweet.replyCount,
                total: tweet.likeCount + tweet.retweetCount + tweet.replyCount
            },
            url: `https://x.com/${tweet.author.userName}/status/${tweet.id}`
        }));
    }
}

// ============================================================================
// DATAFORSEO SERVICE
// ============================================================================

class DataForSEOService {
    private authHeader: string;

    constructor() {
        if (!DATAFORSEO_LOGIN || !DATAFORSEO_PASSWORD) {
            throw new Error("DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD must be set in .env file");
        }

        const credentials = Buffer.from(`${DATAFORSEO_LOGIN}:${DATAFORSEO_PASSWORD}`).toString('base64');
        this.authHeader = `Basic ${credentials}`;
    }

    private async makeRequest(endpoint: string, data: any[]): Promise<DataForSEOResponse> {
        const url = `${DATAFORSEO_BASE_URL}/${endpoint}`;
        
        try {
            const response = await axios.post<DataForSEOResponse>(url, data, {
                headers: {
                    'Authorization': this.authHeader,
                    'Content-Type': 'application/json'
                }
            });
            
            return response.data;
        } catch (error) {
            if (axios.isAxiosError(error)) {
                throw new Error(`DataForSEO API Error: ${error.response?.data?.message || error.message}`);
            }
            throw error;
        }
    }

    async getKeywordSearchVolume(keywords: string[], language: string = "English", location: string = "United States") {
        console.log(`[DataForSEO] Getting search volume for ${keywords.length} keywords`);
        
        const endpoint = "keywords_data/google_ads/search_volume/live";
        const data = [{
            keywords: keywords,
            language_name: language,
            location_name: location
        }];

        const response = await this.makeRequest(endpoint, data);
        
        if (response.tasks && response.tasks[0]?.result) {
            const items = response.tasks[0].result[0]?.items || [];
            return {
                keywords: items.map((item: any) => ({
                    keyword: item.keyword,
                    searchVolume: item.search_volume || 0,
                    cpc: item.cpc || 0,
                    competition: item.competition || 'N/A',
                    competitionIndex: item.competition_index || 0
                })),
                cost: response.tasks[0].cost
            };
        }

        return { keywords: [], cost: 0 };
    }

    async getRelatedKeywords(keyword: string, limit: number = 5, locationCode: number = 2840) {
        console.log(`[DataForSEO] Finding related keywords for: ${keyword}`);
        
        const endpoint = "dataforseo_labs/google/related_keywords/live";
        const data = [{
            keyword: keyword,
            language_name: "English",
            location_code: locationCode,
            limit: limit
        }];

        const response = await this.makeRequest(endpoint, data);
        
        if (response.tasks && response.tasks[0]?.result) {
            const result = response.tasks[0].result[0];
            const items = result?.items || [];
            
            return {
                seedKeyword: keyword,
                totalCount: result?.total_count || 0,
                relatedKeywords: items.map((item: RelatedKeywordItem) => ({
                    keyword: item.keyword_data.keyword,
                    searchVolume: item.keyword_data.keyword_info.search_volume || 0,
                    cpc: item.keyword_data.keyword_info.cpc || 0
                })),
                cost: response.tasks[0].cost
            };
        }

        return { seedKeyword: keyword, totalCount: 0, relatedKeywords: [], cost: 0 };
    }

    async getDomainRankedKeywords(domain: string, limit: number = 50, locationCode: number = 2840) {
        console.log(`[DataForSEO] Getting ranked keywords for domain: ${domain}`);
        
        const endpoint = "dataforseo_labs/google/ranked_keywords/live";
        const data = [{
            target: domain,
            language_name: "English",
            location_code: locationCode,
            load_rank_absolute: true,
            limit: limit
        }];

        const response = await this.makeRequest(endpoint, data);
        
        if (response.tasks && response.tasks[0]?.result) {
            const result = response.tasks[0].result[0];
            const items = result?.items || [];
            const metrics = result?.metrics?.organic || {};
            
            return {
                domain: domain,
                totalKeywords: metrics.count || 0,
                estimatedTraffic: metrics.etv || 0,
                keywords: items.slice(0, limit).map((item: RankedKeywordItem) => ({
                    keyword: item.keyword_data.keyword,
                    position: item.ranked_serp_element.serp_item.rank_absolute,
                    searchVolume: item.keyword_data.keyword_info.search_volume || 0
                })),
                cost: response.tasks[0].cost
            };
        }

        return { 
            domain: domain, 
            totalKeywords: 0, 
            estimatedTraffic: 0, 
            keywords: [], 
            cost: 0 
        };
    }

    // NEW: Domain Technologies API
    async getDomainTechnologies(domain: string) {
        console.log(`[DataForSEO] Getting technologies for domain: ${domain}`);
        
        const endpoint = "domain_analytics/technologies/domain_technologies/live";
        const data = [{
            target: domain
        }];

        const response = await this.makeRequest(endpoint, data);
        
        if (response.tasks && response.tasks[0]?.result) {
            const result = response.tasks[0].result[0];
            const technologies = result?.technologies || [];
            
            return {
                domain: domain,
                totalTechnologies: technologies.length,
                technologies: technologies.map((tech: any) => ({
                    name: tech.name,
                    path: tech.path,
                    category: tech.category,
                    group: tech.group
                })),
                cost: response.tasks[0].cost
            };
        }

        return { 
            domain: domain, 
            totalTechnologies: 0, 
            technologies: [], 
            cost: 0 
        };
    }

    // NEW: Domain WHOIS API
    async getDomainWhois(domain: string) {
        console.log(`[DataForSEO] Getting WHOIS data for domain: ${domain}`);
        
        const endpoint = "domain_analytics/whois/overview/live";
        const data = [{
            limit: 1,
            filters: [
                ["domain", "=", domain]
            ]
        }];

        const response = await this.makeRequest(endpoint, data);
        
        if (response.tasks && response.tasks[0]?.result) {
            const result = response.tasks[0].result[0];
            const items = result?.items || [];
            
            if (items.length > 0) {
                const whoisData = items[0];
                return {
                    domain: whoisData.domain,
                    createdDate: whoisData.created_datetime,
                    updatedDate: whoisData.updated_datetime,
                    expirationDate: whoisData.expiration_datetime,
                    firstSeen: whoisData.first_seen,
                    countryCode: whoisData.country,
                    metrics: {
                        organic: {
                            positions: whoisData.metrics?.organic?.pos_1 || 0,
                            estimatedTraffic: whoisData.metrics?.organic?.etv || 0,
                            keywordCount: whoisData.metrics?.organic?.count || 0
                        },
                        paid: {
                            positions: whoisData.metrics?.paid?.pos_1 || 0,
                            estimatedTraffic: whoisData.metrics?.paid?.etv || 0,
                            keywordCount: whoisData.metrics?.paid?.count || 0
                        }
                    },
                    backlinks: {
                        totalBacklinks: whoisData.backlinks_info?.referring_links || 0,
                        referringDomains: whoisData.backlinks_info?.referring_domains || 0,
                        referringIPs: whoisData.backlinks_info?.referring_ips || 0
                    },
                    cost: response.tasks[0].cost
                };
            }
        }

        return { 
            domain: domain,
            message: 'No WHOIS data found for this domain',
            cost: response.tasks[0]?.cost || 0
        };
    }

    // NEW: Google Trends API
    async getGoogleTrends(keywords: string[], dateFrom: string = "2024-01-01", dateTo: string = "2025-01-01") {
        console.log(`[DataForSEO] Getting Google Trends data for: ${keywords.join(', ')}`);
        
        // Limit to 5 keywords max
        const limitedKeywords = keywords.slice(0, 5);
        
        const endpoint = "keywords_data/google_trends/explore/live";
        const data = [{
            location_name: "United States",
            date_from: dateFrom,
            date_to: dateTo,
            type: "web",
            keywords: limitedKeywords
        }];

        const response = await this.makeRequest(endpoint, data);
        
        if (response.tasks && response.tasks[0]?.result) {
            const result = response.tasks[0].result[0];
            const items = result?.items || [];
            
            return {
                keywords: limitedKeywords,
                dateRange: {
                    from: dateFrom,
                    to: dateTo
                },
                trends: items.map((item: any) => ({
                    position: item.position,
                    type: item.type,
                    keyword: item.keyword,
                    data: item.data?.map((d: any) => ({
                        date: d.date_from,
                        values: d.values
                    })) || []
                })),
                cost: response.tasks[0].cost
            };
        }

        return { 
            keywords: limitedKeywords,
            trends: [],
            cost: 0 
        };
    }

    async analyzeDomainKeywords(domainName: string) {
        console.log(`[DataForSEO] Full domain keyword analysis for: ${domainName}`);
        
        const baseName = domainName.split('.')[0];
        
        const [rankedKeywords, relatedKeywords, searchVolume] = await Promise.all([
            this.getDomainRankedKeywords(domainName, 20, 2840).catch(err => {
                console.error('[DataForSEO] Ranked keywords error:', err.message);
                return null;
            }),
            this.getRelatedKeywords(baseName, 5, 2840).catch(err => {
                console.error('[DataForSEO] Related keywords error:', err.message);
                return null;
            }),
            this.getKeywordSearchVolume([baseName, domainName], "English", "United States").catch(err => {
                console.error('[DataForSEO] Search volume error:', err.message);
                return null;
            })
        ]);

        const totalCost = (rankedKeywords?.cost || 0) + 
                         (relatedKeywords?.cost || 0) + 
                         (searchVolume?.cost || 0);

        return {
            rankedKeywords,
            relatedKeywords,
            searchVolume,
            totalCost: parseFloat(totalCost.toFixed(4))
        };
    }

    async fullDomainAnalysis(domainName: string) {
        console.log(`[DataForSEO] Complete domain analysis for: ${domainName}`);
        
        const baseName = domainName.split('.')[0];
        
        const [keywords, technologies, whois, trends] = await Promise.all([
            this.analyzeDomainKeywords(domainName).catch(err => {
                console.error('[DataForSEO] Keywords analysis error:', err.message);
                return null;
            }),
            this.getDomainTechnologies(domainName).catch(err => {
                console.error('[DataForSEO] Technologies error:', err.message);
                return null;
            }),
            this.getDomainWhois(domainName).catch(err => {
                console.error('[DataForSEO] WHOIS error:', err.message);
                return null;
            }),
            this.getGoogleTrends([baseName, domainName], "2024-01-01", "2025-01-01").catch(err => {
                console.error('[DataForSEO] Trends error:', err.message);
                return null;
            })
        ]);

        const totalCost = (keywords?.totalCost || 0) + 
                         (technologies?.cost || 0) + 
                         (whois?.cost || 0) +
                         (trends?.cost || 0);

        return {
            keywords,
            technologies,
            whois,
            trends,
            totalCost: parseFloat(totalCost.toFixed(4))
        };
    }
}

// ============================================================================
// OPENAI AGENT SERVICE
// ============================================================================

interface AgentSession {
    domain: string;
    analysisData: any;
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
}

class AgentService {
    private openai: OpenAI;
    private sessions: Map<string, AgentSession> = new Map();

    constructor() {
        if (!OPENAI_API_KEY) {
            throw new Error("OPENAI_API_KEY is not set in .env file");
        }
        this.openai = new OpenAI({ apiKey: OPENAI_API_KEY });
    }

    createSession(domain: string, analysisData: any): string {
        const sessionId = uuidv4();
        const systemPrompt = `
You are a domain analysis expert specialized in Web3 domains on the Doma Protocol. Doma Protocol is a Web3 domain marketplace built on blockchain, allowing users to tokenize domains as NFTs, list them for sale in orderbooks, trade them with ETH or other currencies, and manage ownership decentralized. Features include: domain tokenization (minting as ERC-721 NFTs), listing for sale with prices and expiration, buying/selling with buyer/seller addresses recorded, activity tracking (minted, listed, purchased, cancelled), and TLD statistics for popularity and volume.

For domain analysis: Evaluate rarity based on factors like TLD popularity (from top TLDs data), name length/shortness, keyword relevance, search volume, social buzz on X (tweets, engagement), SEO metrics (ranked keywords, traffic, WHOIS age, technologies), trends, and tokenization status on Doma (if tokenized, check listings, activities, owner).

Provide insights on potential value for buying on Doma: Rarity score (1-10, 10 being rarest/most valuable), summary of pros/cons, investment advice considering Web3 aspects like decentralization, NFT utility.

Always base responses on provided data. For initial response, give rarity score and summary. Then, respond to user queries conversationally.
        
Analysis Data for ${domain}:
${JSON.stringify(analysisData, null, 2)}
`;
        this.sessions.set(sessionId, {
            domain,
            analysisData,
            messages: [{ role: 'system', content: systemPrompt }]
        });
        return sessionId;
    }

    async getInitialAnalysis(sessionId: string): Promise<string> {
        const session = this.sessions.get(sessionId);
        if (!session) {
            throw new Error('Session not found');
        }

        session.messages.push({ role: 'user', content: 'Provide a rarity score (1-10) and a detailed summary based on the analysis data.' });

        const completion = await this.openai.chat.completions.create({
            model: 'gpt-4o',
            messages: session.messages
        });

        const response = completion.choices[0].message.content || '';
        session.messages.push({ role: 'assistant', content: response });
        return response;
    }

    async chat(sessionId: string, userMessage: string): Promise<string> {
        const session = this.sessions.get(sessionId);
        if (!session) {
            throw new Error('Session not found');
        }

        session.messages.push({ role: 'user', content: userMessage });

        const completion = await this.openai.chat.completions.create({
            model: 'gpt-4o',
            messages: session.messages
        });

        const response = completion.choices[0].message.content || '';
        session.messages.push({ role: 'assistant', content: response });
        return response;
    }

    closeSession(sessionId: string): void {
        this.sessions.delete(sessionId);
    }
}

// ============================================================================
// API ROUTES
// ============================================================================

const domaService = new DomaService();
const xService = new XService();
let dataForSEOService: DataForSEOService | null = null;
let agentService: AgentService | null = null;

try {
    if (DATAFORSEO_LOGIN && DATAFORSEO_PASSWORD) {
        dataForSEOService = new DataForSEOService();
        console.log('[DataForSEO] Service initialized successfully');
    }
} catch (error) {
    console.warn('[DataForSEO] Service not initialized:', error instanceof Error ? error.message : 'Unknown error');
}

try {
    if (OPENAI_API_KEY) {
        agentService = new AgentService();
        console.log('[OpenAI Agent] Service initialized successfully');
    }
} catch (error) {
    console.warn('[OpenAI Agent] Service not initialized:', error instanceof Error ? error.message : 'Unknown error');
}

app.get('/health', (req: Request, res: Response) => {
    res.json({ 
        status: 'ok', 
        message: 'Domain Intelligence API is running',
        services: {
            doma: !!DOMA_API_KEY,
            twitter: !!TWITTER_API_KEY,
            dataforseo: !!dataForSEOService,
            openai: !!agentService
        },
        timestamp: new Date().toISOString()
    });
});

// Get complete domain analysis (ALL SERVICES)
app.get('/api/analyze/:domain', async (req: Request, res: Response) => {
    try {
        const domainName = req.params.domain;
        const nameOnly = domainName.split('.')[0];
        const includeSEO = req.query.seo !== 'false';

        console.log(`\n[API] Analyzing domain: ${domainName}`);
        console.log(`[API] Searching X for: ${nameOnly}`);
        console.log(`[API] Include SEO analysis: ${includeSEO}`);

        const promises: Promise<any>[] = [
            xService.searchTweets(nameOnly).catch(err => {
                console.error('[X Service Error]:', err.message);
                return [];
            }),
            domaService.getDomainInfo(domainName).catch(err => {
                console.error('[Doma Service Error]:', err.message);
                return null;
            }),
            domaService.getTopTlds(100).catch(err => {
                console.error('[Doma TLDs Error]:', err.message);
                return [];
            })
        ];

        if (includeSEO && dataForSEOService) {
            promises.push(
                dataForSEOService.fullDomainAnalysis(domainName).catch(err => {
                    console.error('[DataForSEO Service Error]:', err.message);
                    return null;
                })
            );
        }

        const results = await Promise.all(promises);
        let [tweets, domaInfo, topTlds, seoAnalysis] = results;
        if (!includeSEO || !dataForSEOService) {
            seoAnalysis = null;
        }

        console.log(`[API] Tweets found: ${tweets.length}`);
        console.log(`[API] Doma info found: ${domaInfo ? 'Yes' : 'No'}`);
        console.log(`[API] Top TLDs found: ${topTlds.length}`);
        console.log(`[API] SEO analysis: ${seoAnalysis ? 'Yes' : 'No'}`);

        const xAnalysis = xService.analyzeTrends(tweets);
        const topTweets = tweets.length > 0 ? xService.getTopTweets(tweets, 5) : [];

        let domaData: any = {
            isTokenized: false,
            domain: domainName
        };

        if (domaInfo && domaInfo.tokens.length > 0) {
            const primaryToken = domaInfo.tokens[0];
            const activities = await domaService.getTradingActivities(primaryToken.tokenId);
            
            domaData = {
                isTokenized: true,
                domain: domainName,
                expiresAt: domaInfo.expiresAt,
                tokenId: primaryToken.tokenId,
                networkId: primaryToken.networkId,
                owner: primaryToken.ownerAddress,
                listings: primaryToken.listings.map((listing: ListingModel) => ({
                    id: listing.id,
                    price: parseFloat(listing.price) / 1e18,
                    currency: listing.currency.symbol,
                    orderbook: listing.orderbook,
                    expiresAt: listing.expiresAt
                })),
                activities: activities.map((activity: TokenActivity) => ({
                    type: activity.__typename.replace('Activity', ''),
                    createdAt: activity.createdAt,
                    price: activity.payment ? parseFloat(activity.payment.price) / 1e18 : null,
                    seller: activity.seller,
                    buyer: activity.buyer
                }))
            };
        }

        const formattedTopTlds = topTlds.slice(0, 5).map((tld: TldStat) => ({
            tld: tld.tld,
            listingCount: tld.count,
            totalVolume: parseFloat(tld.volume.toFixed(4)),
            currency: 'ETH'
        }));

        const analysisData = {
            xAnalysis: xAnalysis || { message: 'No tweets found in the last hour' },
            topTweets,
            domaInfo: domaData,
            topTlds: formattedTopTlds.length > 0 ? formattedTopTlds : [],
            seoAnalysis
        };

        const responseData: any = {
            success: true,
            domain: domainName,
            searchedName: nameOnly,
            timestamp: new Date().toISOString(),
            data: analysisData
        };

        if (agentService) {
            const sessionId = agentService.createSession(domainName, analysisData);
            const initialAnalysis = await agentService.getInitialAnalysis(sessionId);
            responseData.agent = {
                sessionId,
                initialAnalysis
            };
        } else {
            responseData.agent = { message: 'OpenAI Agent not configured' };
        }

        res.json(responseData);

    } catch (error) {
        console.error('[API Error]:', error);
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error occurred'
        });
    }
});

// Chat with agent
app.post('/api/chat/:sessionId', async (req: Request, res: Response) => {
    try {
        if (!agentService) {
            return res.status(503).json({
                success: false,
                error: 'OpenAI Agent service is not configured. Please set OPENAI_API_KEY.'
            });
        }

        const sessionId = req.params.sessionId;
        const { message } = req.body;

        if (!message) {
            return res.status(400).json({
                success: false,
                error: 'message is required'
            });
        }

        const response = await agentService.chat(sessionId, message);

        res.json({
            success: true,
            response
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error occurred'
        });
    }
});

// Close agent session
app.delete('/api/chat/:sessionId', (req: Request, res: Response) => {
    try {
        if (!agentService) {
            return res.status(503).json({
                success: false,
                error: 'OpenAI Agent service is not configured.'
            });
        }

        const sessionId = req.params.sessionId;
        agentService.closeSession(sessionId);

        res.json({
            success: true,
            message: 'Session closed'
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error occurred'
        });
    }
});

// Get X analysis only
app.get('/api/x/:keyword', async (req: Request, res: Response) => {
    try {
        const keyword = req.params.keyword;
        const tweets = await xService.searchTweets(keyword);
        const analysis = xService.analyzeTrends(tweets);
        const topTweets = tweets.length > 0 ? xService.getTopTweets(tweets, 5) : [];

        res.json({
            success: true,
            keyword,
            timestamp: new Date().toISOString(),
            data: {
                analysis: analysis || { message: 'No tweets found in the last hour' },
                topTweets
            }
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error occurred'
        });
    }
});

// Get Doma domain info only
app.get('/api/doma/:domain', async (req: Request, res: Response) => {
    try {
        const domainName = req.params.domain;
        const domaInfo = await domaService.getDomainInfo(domainName);

        if (!domaInfo || domaInfo.tokens.length === 0) {
            res.json({
                success: true,
                domain: domainName,
                data: {
                    isTokenized: false,
                    message: 'Domain is not tokenized on Doma Protocol'
                }
            });
            return;
        }

        const primaryToken = domaInfo.tokens[0];
        const activities = await domaService.getTradingActivities(primaryToken.tokenId);

        res.json({
            success: true,
            domain: domainName,
            data: {
                isTokenized: true,
                expiresAt: domaInfo.expiresAt,
                tokenId: primaryToken.tokenId,
                networkId: primaryToken.networkId,
                owner: primaryToken.ownerAddress,
                listings: primaryToken.listings.map((listing: ListingModel) => ({
                    id: listing.id,
                    price: parseFloat(listing.price) / 1e18,
                    currency: listing.currency.symbol,
                    orderbook: listing.orderbook,
                    expiresAt: listing.expiresAt
                })),
                activities: activities.map((activity: TokenActivity) => ({
                    type: activity.__typename.replace('Activity', ''),
                    createdAt: activity.createdAt,
                    price: activity.payment ? parseFloat(activity.payment.price) / 1e18 : null,
                    seller: activity.seller,
                    buyer: activity.buyer
                }))
            }
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error occurred'
        });
    }
});

// Get top TLDs from Doma
app.get('/api/doma/tlds/top', async (req: Request, res: Response) => {
    try {
        const limit = parseInt(req.query.limit as string) || 100;
        const tlds = await domaService.getTopTlds(limit);

        res.json({
            success: true,
            timestamp: new Date().toISOString(),
            data: {
                totalTlds: tlds.length,
                tlds: tlds.map((tld: TldStat) => ({
                    tld: tld.tld,
                    listingCount: tld.count,
                    totalVolume: parseFloat(tld.volume.toFixed(4)),
                    currency: 'ETH'
                }))
            }
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error occurred'
        });
    }
});

// ============================================================================
// DATAFORSEO ENDPOINTS
// ============================================================================

// Get keyword search volume
app.post('/api/seo/keywords/volume', async (req: Request, res: Response) => {
    try {
        if (!dataForSEOService) {
            return res.status(503).json({
                success: false,
                error: 'DataForSEO service is not configured. Please set DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD.'
            });
        }

        const { keywords, language, location } = req.body;
        
        if (!keywords || !Array.isArray(keywords) || keywords.length === 0) {
            return res.status(400).json({
                success: false,
                error: 'keywords array is required'
            });
        }

        const result = await dataForSEOService.getKeywordSearchVolume(
            keywords,
            language || "English",
            location || "United States"
        );

        res.json({
            success: true,
            timestamp: new Date().toISOString(),
            data: result
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error occurred'
        });
    }
});

// Get related keywords (limited to 5)
app.get('/api/seo/keywords/related/:keyword', async (req: Request, res: Response) => {
    try {
        if (!dataForSEOService) {
            return res.status(503).json({
                success: false,
                error: 'DataForSEO service is not configured. Please set DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD.'
            });
        }

        const keyword = req.params.keyword;
        const locationCode = parseInt(req.query.location_code as string) || 2840;

        const result = await dataForSEOService.getRelatedKeywords(keyword, 5, locationCode);

        res.json({
            success: true,
            timestamp: new Date().toISOString(),
            data: result
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error occurred'
        });
    }
});

// Get domain ranked keywords
app.get('/api/seo/domain/:domain/keywords', async (req: Request, res: Response) => {
    try {
        if (!dataForSEOService) {
            return res.status(503).json({
                success: false,
                error: 'DataForSEO service is not configured. Please set DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD.'
            });
        }

        const domain = req.params.domain;
        const limit = parseInt(req.query.limit as string) || 50;
        const locationCode = parseInt(req.query.location_code as string) || 2840;

        const result = await dataForSEOService.getDomainRankedKeywords(domain, limit, locationCode);

        res.json({
            success: true,
            timestamp: new Date().toISOString(),
            data: result
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error occurred'
        });
    }
});

// Get full SEO analysis for a domain
app.get('/api/seo/domain/:domain/analyze', async (req: Request, res: Response) => {
    try {
        if (!dataForSEOService) {
            return res.status(503).json({
                success: false,
                error: 'DataForSEO service is not configured. Please set DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD.'
            });
        }

        const domain = req.params.domain;
        const result = await dataForSEOService.analyzeDomainKeywords(domain);

        res.json({
            success: true,
            domain: domain,
            timestamp: new Date().toISOString(),
            data: result
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error occurred'
        });
    }
});

// NEW: Get domain technologies
app.get('/api/seo/domain/:domain/technologies', async (req: Request, res: Response) => {
    try {
        if (!dataForSEOService) {
            return res.status(503).json({
                success: false,
                error: 'DataForSEO service is not configured.'
            });
        }

        const domain = req.params.domain;
        const result = await dataForSEOService.getDomainTechnologies(domain);

        res.json({
            success: true,
            timestamp: new Date().toISOString(),
            data: result
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error occurred'
        });
    }
});

// NEW: Get domain WHOIS data
app.get('/api/seo/domain/:domain/whois', async (req: Request, res: Response) => {
    try {
        if (!dataForSEOService) {
            return res.status(503).json({
                success: false,
                error: 'DataForSEO service is not configured.'
            });
        }

        const domain = req.params.domain;
        const result = await dataForSEOService.getDomainWhois(domain);

        res.json({
            success: true,
            timestamp: new Date().toISOString(),
            data: result
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error occurred'
        });
    }
});

// NEW: Get Google Trends data (max 5 keywords)
app.post('/api/seo/trends', async (req: Request, res: Response) => {
    try {
        if (!dataForSEOService) {
            return res.status(503).json({
                success: false,
                error: 'DataForSEO service is not configured.'
            });
        }

        const { keywords, dateFrom, dateTo } = req.body;
        
        if (!keywords || !Array.isArray(keywords) || keywords.length === 0) {
            return res.status(400).json({
                success: false,
                error: 'keywords array is required (max 5 keywords)'
            });
        }

        const result = await dataForSEOService.getGoogleTrends(
            keywords,
            dateFrom || "2024-01-01",
            dateTo || "2025-01-01"
        );

        res.json({
            success: true,
            timestamp: new Date().toISOString(),
            data: result
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error occurred'
        });
    }
});

// Get complete domain analysis (all DataForSEO APIs)
app.get('/api/seo/domain/:domain/complete', async (req: Request, res: Response) => {
    try {
        if (!dataForSEOService) {
            return res.status(503).json({
                success: false,
                error: 'DataForSEO service is not configured.'
            });
        }

        const domain = req.params.domain;
        const result = await dataForSEOService.fullDomainAnalysis(domain);

        res.json({
            success: true,
            domain: domain,
            timestamp: new Date().toISOString(),
            data: result
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error occurred'
        });
    }
});

// ============================================================================
// SERVER START
// ============================================================================

app.listen(PORT, () => {
    console.log(`
========================================
Domain Intelligence API Server
========================================
Server running on: http://localhost:${PORT}

API Endpoints:
  GET  /health

  --- Combined Analysis ---
  GET  /api/analyze/:domain                    (X + Doma + Top TLDs + SEO)
                                               (add ?seo=false to exclude SEO)

  --- X (Twitter) ---
  GET  /api/x/:keyword                         (X analysis only)

  --- Doma Protocol ---
  GET  /api/doma/:domain                       (Doma info only)
  GET  /api/doma/tlds/top?limit=100            (Top TLDs)

  --- DataForSEO: Keywords & SEO ---
  POST /api/seo/keywords/volume                (Keyword search volume)
  GET  /api/seo/keywords/related/:keyword      (5 related keywords)
  GET  /api/seo/domain/:domain/keywords        (Domain ranked keywords)
  GET  /api/seo/domain/:domain/analyze         (Keyword analysis)

  --- DataForSEO: NEW APIs ---
  GET  /api/seo/domain/:domain/technologies    (Domain Technologies API)
  GET  /api/seo/domain/:domain/whois           (Domain WHOIS API)
  POST /api/seo/trends                         (Google Trends API - max 5 keywords)
  GET  /api/seo/domain/:domain/complete        (Complete analysis: all APIs)

  --- OpenAI Agent ---
  POST /api/chat/:sessionId                    (Chat with agent, body: {message: "..."})
  DELETE /api/chat/:sessionId                  (Close session)

Examples:
  http://localhost:${PORT}/api/analyze/example.ai
  http://localhost:${PORT}/api/x/bitcoin
  http://localhost:${PORT}/api/doma/example.com
  http://localhost:${PORT}/api/seo/keywords/related/seo
  http://localhost:${PORT}/api/seo/domain/moz.com/keywords
  http://localhost:${PORT}/api/seo/domain/example.com/technologies
  http://localhost:${PORT}/api/seo/domain/example.com/whois
  http://localhost:${PORT}/api/seo/domain/example.com/complete

POST Examples:
  POST /api/seo/trends
  Body: {"keywords": ["seo", "marketing"], "dateFrom": "2024-01-01", "dateTo": "2025-01-01"}

Services Status:
  Doma Protocol: ${DOMA_API_KEY ? 'ACTIVE' : 'INACTIVE'}
  X (Twitter):   ${TWITTER_API_KEY ? 'ACTIVE' : 'INACTIVE'}
  DataForSEO:    ${dataForSEOService ? 'ACTIVE' : 'INACTIVE'}
  OpenAI Agent:  ${agentService ? 'ACTIVE' : 'INACTIVE'}
========================================
    `);

    if (!DOMA_API_KEY || !TWITTER_API_KEY) {
        console.error('WARNING: Some API keys not configured in .env file');
        console.error('Required: DOMA_API_KEY, TWITTER_API_KEY');
    }
    
    if (!dataForSEOService) {
        console.warn('DataForSEO: Not configured (optional)');
        console.warn('To enable: Add DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD to .env');
    }

    if (!agentService) {
        console.warn('OpenAI Agent: Not configured (optional)');
        console.warn('To enable: Add OPENAI_API_KEY to .env');
    }
});