"use strict";

/**
 * BOSS 直聘常用城市与筛选参数字典（公开通用版）。
 * 仅提供官方公开搜索 URL 参数映射，方便任意城市、任意专业用户一键构建筛选链接。
 */
const CITY_CODES = Object.freeze({
  "全国": "100010000",
  "北京": "101010100",
  "上海": "101020100",
  "天津": "101030100",
  "重庆": "101040100",
  "广州": "101280100",
  "深圳": "101280600",
  "杭州": "101210100",
  "南京": "101190100",
  "苏州": "101190400",
  "无锡": "101190200",
  "常州": "101191100",
  "南通": "101190500",
  "徐州": "101190800",
  "宁波": "101210400",
  "温州": "101210700",
  "嘉兴": "101210300",
  "绍兴": "101210500",
  "成都": "101270100",
  "武汉": "101200100",
  "西安": "101110100",
  "长沙": "101250100",
  "郑州": "101180100",
  "合肥": "101220100",
  "厦门": "101230200",
  "福州": "101230100",
  "青岛": "101120200",
  "济南": "101120100",
  "大连": "101070200",
  "沈阳": "101070100",
  "哈尔滨": "101050100",
  "长春": "101060100",
  "昆明": "101290100",
  "贵阳": "101260100",
  "南昌": "101240100",
  "太原": "101100100",
  "石家庄": "101090100",
  "南宁": "101300100",
  "海口": "101310100",
  "珠海": "101280700",
  "佛山": "101280800",
  "东莞": "101281600",
  "中山": "101281700",
  "惠州": "101280300",
  "兰州": "101160100",
  "乌鲁木齐": "101130100"
});

// 注意：BOSS 搜索 URL 的 experience 参数一次仅支持单个值
const EXPERIENCE_CODES = Object.freeze({
  "不限": "",
  "经验不限": "101",
  "在校/应届": "108",
  "应届": "108",
  "在校": "108",
  "1年以内": "103",
  "1-3年": "104",
  "3-5年": "105",
  "5-10年": "106",
  "10年以上": "107"
});

const SALARY_CODES = Object.freeze({
  "不限": "",
  "3K以下": "402",
  "3-5K": "403",
  "5-10K": "404",
  "10-20K": "405",
  "20-50K": "406",
  "50K以上": "407"
});

const DEGREE_CODES = Object.freeze({
  "不限": "",
  "大专": "202",
  "本科": "203",
  "硕士": "204",
  "博士": "205"
});

const JOB_TYPE_CODES = Object.freeze({
  "不限": "",
  "全职": "1901",
  "兼职": "1903"
});

function lookupCode(map, value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  if (/^\d{3,12}$/.test(raw)) return raw;
  if (Object.prototype.hasOwnProperty.call(map, raw)) return map[raw];
  const upper = raw.toUpperCase().replace(/\s+/g, "");
  for (const [k, v] of Object.entries(map)) {
    if (k.toUpperCase().replace(/\s+/g, "") === upper) return v;
  }
  return "";
}

function buildBossSearchUrl({
  city = "全国",
  query = "",
  experience = "",
  salary = "",
  degree = "",
  jobType = ""
} = {}) {
  const params = new URLSearchParams();
  if (String(query || "").trim()) {
    params.set("query", String(query).trim());
  }
  const cityCode = lookupCode(CITY_CODES, city) || CITY_CODES["全国"];
  params.set("city", cityCode);

  const expCode = lookupCode(EXPERIENCE_CODES, experience);
  if (expCode) params.set("experience", expCode);

  const salCode = lookupCode(SALARY_CODES, salary);
  if (salCode) params.set("salary", salCode);

  const degCode = lookupCode(DEGREE_CODES, degree);
  if (degCode) params.set("degree", degCode);

  const jtCode = lookupCode(JOB_TYPE_CODES, jobType);
  if (jtCode) params.set("jobType", jtCode);

  return `https://www.zhipin.com/web/geek/jobs?${params.toString()}`;
}

module.exports = {
  CITY_CODES,
  EXPERIENCE_CODES,
  SALARY_CODES,
  DEGREE_CODES,
  JOB_TYPE_CODES,
  lookupCode,
  buildBossSearchUrl
};
