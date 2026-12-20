import { describe, expect, it } from "vitest";
import { parseLenientJson } from "./lenient-json";

/**
 * The user's EXACT truncated payloads (round 15 report — the sandbox runner
 * capped tool.result events at 4000 chars): both end mid-URL inside the 9th
 * (image) / 5th (video) result item.
 */
const TRUNCATED_IMAGE_SEARCH =
  '{"success": true, "output": {"query": "AI agents 2026 latest news", "type": "image", "results": [{"title": "OpenClaw AI Agents Talking on Moltbook Network: Latest News 2026 - NeuraPlusAI Blog", "url": "https://neuraplus-ai.github.io/blog/openclaw-ai-agents-talking-on-moltbook-network-latest-news-2026.html", "domain": "neuraplus-ai.github.io", "imageUrl": "https://neuraplus-ai.github.io/assets/images/blog/openclaw-ai-agents-talking-on-moltbook-network-latest-news-2026.jpg", "thumbnail": "https://tse2.mm.bing.net/th/id/OIP.tfBNTceOp6SGphlB9OsKDQHaD4?r=0&pid=Api", "width": 1200, "height": 630, "source": "neuraplus-ai.github.io", "provider": "ddg"}, {"title": "The 10 Best AI Agents in 2026: Tested + Full comparison", "url": "https://techjustify.com/best-ai-agents/", "domain": "techjustify.com", "imageUrl": "https://techjustify.com/wp-content/uploads/2025/12/Best-Ai-Agents-in-2026-2-1-1024x538.jpg", "thumbnail": "https://tse3.mm.bing.net/th/id/OIP.ROiRCkZ9m8WLBEVmyXimOQHaD5?r=0&pid=Api", "width": 1024, "height": 538, "source": "techjustify.com", "provider": "ddg"}, {"title": "15 AI Agents Trends to Watch in 2026 - Analytics Vidhya", "url": "https://www.analyticsvidhya.com/blog/2026/01/ai-agents-trends/", "domain": "analyticsvidhya.com", "imageUrl": "https://cdn.analyticsvidhya.com/wp-content/uploads/2026/01/AI-Agents-2026-2.webp", "thumbnail": "https://tse4.mm.bing.net/th/id/OIP.rS5yIhlExUytXAEjlAp0vQAAAA?r=0&pid=Api", "width": 474, "height": 316, "source": "analyticsvidhya.com", "provider": "ddg"}, {"title": "How AI Agents Are Changing the Tech Industry", "url": "https://newsbix.com/ai-agents-transform-tech-industry-2026/", "domain": "newsbix.com", "imageUrl": "https://newsbix.com/wp-content/uploads/2026/03/AI-Agents-800x445.webp", "thumbnail": "https://tse1.mm.bing.net/th/id/OIP.--zpT1Grhd8oj7n0zI0PTgHaEH?r=0&pid=Api", "width": 800, "height": 445, "source": "newsbix.com", "provider": "ddg"}, {"title": "AI Agents Conference 2026 | Learn Agentic AI, Build…", "url": "https://createwith.com/event/nottingham-ai-agents-conference-2026-learn-agentic-ai-build-autonomous--apr-2026", "domain": "createwith.com", "imageUrl": "https://aiagentsconference.live/og.jpg", "thumbnail": "https://tse2.mm.bing.net/th/id/OIP.AOi60rWVld-tJxs3WV7CSAHaD4?r=0&pid=Api", "width": 1200, "height": 630, "source": "createwith.com", "provider": "ddg"}, {"title": "AI Agents in 2026: Transforming Modern Business", "url": "https://www.truevalueinfosoft.com/ai-agents-2026-business.html", "domain": "truevalueinfosoft.com", "imageUrl": "https://www.truevalueinfosoft.com/assets/img/blog/ai-agents-2026-business.webp", "thumbnail": "https://tse3.mm.bing.net/th/id/OIP.q74B1t33YfCS-OXYIVcMegHaE8?r=0&pid=Api", "width": 1500, "height": 1000, "source": "truevalueinfosoft.com", "provider": "ddg"}, {"title": "AI Agent Conferences AI Leaders Must Attend in 2026", "url": "https://www.clickittech.com/ai/ai-agent-conferences/", "domain": "clickittech.com", "imageUrl": "https://www.clickittech.com/wp-content/uploads/2025/12/AI-Agent-Conferences-AI-Leaders-Must-Attend-in-2026.png", "thumbnail": "https://tse4.mm.bing.net/th/id/OIP.Dsw4Px0LW9kn8fOQJaTTfAAAAA?r=0&pid=Api", "width": 474, "height": 591, "source": "clickittech.com", "provider": "ddg"}, {"title": "Top 5 AI Agent Trends for 2026", "url": "https://www.usaii.org/ai-insights/top-5-ai-agent-trends-for-2026", "domain": "usaii.org", "imageUrl": "https://ik.imagekit.io/edtechdigit/usaii/content/images/top-5-ai-agent-trends-for-2026.png", "thumbnail": "https://tse2.mm.bing.net/th/id/OIP.sCkkiHL-EMWJ0bvVthL1wAHaEK?r=0&pid=Api", "width": 1920, "height": 1080, "source": "usaii.org", "provider": "ddg"}, {"title": "Latest AI News Transforming The World In 2026 - Newsille", "url": "https://newsille.com/latest-ai-news-transforming-the-world-in-2026/", "domain": "newsille.com", "imageUrl": "https://newsille.com/wp-content/uploads/2026/05/AI_News_Transforming_World_2026_202605071731.jpeg", "thumbnail": "https://tse3.mm.bing.net/th/id/OIP.Zw6';

const TRUNCATED_VIDEO_SEARCH =
  '{"success": true, "output": {"query": "AI agents 2026 latest news", "type": "video", "results": [{"title": "Spies, hacks and existential threats: A year of AI chaos | BBC News", "url": "https://www.youtube.com/watch?v=xFG7gZWL8tA", "domain": "youtube.com", "description": "2026 was the year AI changed everything. But was it also the year we began to lose control? From extraordinary medical breakthroughs to AI agents hacking computer systems without human instructions, artificial intelligence advanced at a breathtaking pace. Chatbots became digital assistants, AI began conducting its own scientific research, and ...", "imageUrl": "https://tse2.mm.bing.net/th/id/OVF.oEBR27OwRN4OyMV4KK4NUA?pid=Api", "thumbnail": "https://tse2.mm.bing.net/th/id/OVF.oEBR27OwRN4OyMV4KK4NUA?pid=Api", "thumbUrl": "https://tse2.mm.bing.net/th/id/OVF.oEBR27OwRN4OyMV4KK4NUA?pid=Api", "videoUrl": "https://www.youtube.com/watch?v=xFG7gZWL8tA", "duration": "24:56", "source": "BBC News", "channelTitle": "BBC News", "viewCount": "115471", "provider": "ddg"}, {"title": "Researchers Warn of AI Deception & Loss of Human Control | WION News", "url": "https://www.youtube.com/watch?v=1XaYJLqgnvQ", "domain": "youtube.com", "description": "Warnings about AI deception and loss of human control have escalated sharply in 2026, driven by high-profile resignations, policy briefs, and incidents where models bypassed containment. About Channel: WION The World is One News examines global issues with in-depth analysis. We will ...", "imageUrl": "https://tse3.mm.bing.net/th?id=OVF.Nu6blWfiXyFyfNM%2fS4i%2fw&pid=Api", "thumbnail": "https://tse3.mm.bing.net/th?id=OVF.Nu6blWfiXyFyfNM%2fS4i%2fw&pid=Api", "thumbUrl": "https://tse3.mm.bing.net/th?id=OVF.Nu6blWfiXyFyfNM%2fS4i%2fw&pid=Api", "videoUrl": "https://www.youtube.com/watch?v=1XaYJLqgnvQ", "duration": "11:17", "source": "WION", "channelTitle": "WION", "viewCount": "3959", "provider": "ddg"}, {"title": "AI Rally Accelerates as Chip Stocks Stage Historic Comeback | 12/17/2026", "url": "https://www.youtube.com/watch?v=FCtIdF9zLQQ", "domain": "youtube.com", "description": "The Close brings you the latest news and analysis.", "imageUrl": "https://tse3.mm.bing.net/th?id=OVF.aietA9xffOBStSxA0Z9E1g?pid=Api", "thumbnail": "https://tse3.mm.bing.net/th?id=OVF.aietA9xffOBStSxA0Z9E1g?pid=Api", "thumbUrl": "https://tse3.mm.bing.net/th?id=OVF.aietA9xffOBStSxA0Z9E1g?pid=Api", "videoUrl": "https://www.youtube.com/watch?v=FCtIdF9zLQQ", "duration": "1:34:44", "source": "Bloomberg Television", "channelTitle": "Bloomberg Television", "viewCount": "3944", "provider": "ddg"}, {"title": "The AI industry is having a Muse moment | The Vergecast", "url": "https://www.youtube.com/watch?v=9Yf9PYc6fx4", "domain": "youtube.com", "description": "About a year ago, a bunch of folks in the tech industry discovered that AI models could suddenly write usable code.", "imageUrl": "https://tse3.mm.bing.net/th?id=OVF.AI9BDWc7pS9a4FTB7X%2bbsg&pid=Api", "thumbnail": "https://tse3.mm.bing.net/th?id=OVF.AI9BDWc7pS9a4FTB7X%2bbsg&pid=Api", "thumbUrl": "https://tse3.mm.bing.net/th?id=OVF.AI9BDWc7pS9a4FTB7X%2bbsg&pid=Api", "videoUrl": "https://www.youtube.com/watch?v=9Yf9PYc6fx4", "duration": "43:22", "source": "The Verge", "channelTitle": "The Verge", "viewCount": "37648", "provider": "ddg"}, {"title": "When Employees Turn AI Against the Company", "url": "https://www.youtube.com/watch?v=dX2Tk0NDMuE';

describe("parseLenientJson (truncated tool-result repair)", () => {
  it("passes valid JSON straight through", () => {
    expect(parseLenientJson('{"a":1}')).toEqual({ a: 1 });
    expect(parseLenientJson('[1,2,3]')).toEqual([1, 2, 3]);
    expect(parseLenientJson('  {"a": [true, null, "x"]} ')).toEqual({ a: [true, null, "x"] });
  });

  it("repairs the user's TRUNCATED image-search payload into a complete envelope", () => {
    expect(() => JSON.parse(TRUNCATED_IMAGE_SEARCH)).toThrow(); // genuinely broken
    const parsed = parseLenientJson<{
      success: boolean;
      output: { type: string; results: Array<{ imageUrl: string; title: string }> };
    }>(TRUNCATED_IMAGE_SEARCH);
    expect(parsed).not.toBeNull();
    expect(parsed!.success).toBe(true);
    expect(parsed!.output.type).toBe("image");
    // All COMPLETE items survive — only the partially-streamed 9th drops.
    expect(parsed!.output.results.length).toBeGreaterThanOrEqual(8);
    expect(parsed!.output.results.length).toBeLessThanOrEqual(9);
    expect(parsed!.output.results[0]!.imageUrl).toContain("neuraplus-ai.github.io");
    expect(parsed!.output.results[0]!.title).toContain("OpenClaw");
  });

  it("repairs the user's TRUNCATED video-search payload into a complete envelope", () => {
    const parsed = parseLenientJson<{
      output: { type: string; results: Array<{ videoUrl: string; duration: string }> };
    }>(TRUNCATED_VIDEO_SEARCH);
    expect(parsed).not.toBeNull();
    expect(parsed!.output.type).toBe("video");
    expect(parsed!.output.results.length).toBeGreaterThanOrEqual(4);
    expect(parsed!.output.results[0]!.videoUrl).toContain("youtube.com/watch");
    expect(parsed!.output.results[0]!.duration).toBe("24:56");
  });

  it("repairs a payload cut mid-number and mid-key", () => {
    expect(parseLenientJson('{"a": {"b": 12')).toEqual({ a: { b: 12 } });
    expect(parseLenientJson('{"items": [{"x": 1}, {"x": 2}, {"x"')).toEqual({
      items: [{ x: 1 }, { x: 2 }],
    });
    expect(parseLenientJson('{"list": ["one", "two", "thr')).toEqual({ list: ["one", "two"] });
  });

  it("keeps escaped quotes and unicode intact", () => {
    const cut = '{"text": "he said \\"hi\\" then \\u00e9", "n';
    expect(parseLenientJson(cut)).toEqual({ text: 'he said "hi" then é' });
  });

  it("returns null for non-JSON text", () => {
    expect(parseLenientJson("hello world")).toBeNull();
    expect(parseLenientJson("1. A plain list\n2. http://x.com")).toBeNull();
    expect(parseLenientJson("")).toBeNull();
  });
});
