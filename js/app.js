/* ==========================================================================
   校历渲染 + 12306 车次查询（Vue 3 全局构建）
   - 时间线：列 = 周，行 = 星期一 ~ 星期日，学期用主题色区分
   - 点击日期：按当前选择的出发地 / 到达地请求 /api/trains 并展示车次
   ========================================================================== */

(function () {
  "use strict";

  const { createApp } = Vue;

  /* ---------------------------- 常量 ---------------------------- */
  const WEEKDAYS = ["星期一", "星期二", "星期三", "星期四", "星期五", "星期六", "星期日"];

  const MONTH_NAME = {
    1: "一月", 2: "二月", 3: "三月", 4: "四月", 5: "五月", 6: "六月",
    7: "七月", 8: "八月", 9: "九月", 10: "十月", 11: "十一月", 12: "十二月",
  };

  const LABEL_W = 96;   // 左侧星期标签列宽
  const CELL_W  = 50;   // 每周列宽

  /* ---------------------------- 日期工具 ---------------------------- */
  const pad = (n) => String(n).padStart(2, "0");

  function toDate(str) {
    const [y, m, d] = str.split("-").map(Number);
    return new Date(y, m - 1, d, 12, 0, 0);   // 取正午，避免时区/夏令时边界问题
  }

  function addDays(date, n) {
    const d = new Date(date);
    d.setDate(d.getDate() + n);
    return d;
  }

  function dateKey(d) {
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
  }

  function diffDays(a, b) {
    return Math.round((b - a) / 86400000);
  }

  function mondayOf(date) {
    const d = new Date(date);
    const wd = (d.getDay() + 6) % 7;   // 周一 = 0
    return addDays(d, -wd);
  }

  const TODAY_KEY = dateKey(new Date());

  /* ---------------------------- 预处理：补全学期信息 ---------------------------- */
  SEMESTERS.forEach((sem) => {
    sem._start  = toDate(sem.start);
    sem._endMon = addDays(sem._start, (sem.weeks - 1) * 7);

    sem._holidays = new Map();
    sem.holidays.forEach((h) => {
      const a = toDate(h.from);
      const b = toDate(h.to);
      for (let i = 0; i <= diffDays(a, b); i++) {
        sem._holidays.set(dateKey(addDays(a, i)), h.name);
      }
    });

    sem._segmentOf = (weekNo) =>
      sem.segments.find((s) => weekNo >= s.from && weekNo <= s.to) || null;
  });

  /* ---------------------------- 生成连续周列 ---------------------------- */
  function buildColumns() {
    const from = toDate(CAL_RANGE.from);
    const to   = toDate(CAL_RANGE.to);

    // 只取「完整周」：周一 ~ 周日都落在范围内，避免首尾出现只有一两天的半周
    let firstMon = mondayOf(from);
    if (diffDays(firstMon, from) > 0) firstMon = addDays(firstMon, 7);

    let lastMon = mondayOf(to);
    if (diffDays(lastMon, to) < 6) lastMon = addDays(lastMon, -7);

    // 兜底：学期数据若超出范围，以学期为准，保证排期不被裁掉
    SEMESTERS.forEach((s) => {
      if (s._start < firstMon) firstMon = s._start;
      if (s._endMon > lastMon) lastMon = s._endMon;
    });

    const cols = [];
    for (let d = new Date(firstMon); d <= lastMon; d = addDays(d, 7)) {
      const monday = new Date(d);
      const sem = SEMESTERS.find(
        (s) => monday >= s._start && monday <= s._endMon
      ) || null;

      const weekNo = sem ? diffDays(sem._start, monday) / 7 + 1 : null;
      const seg = sem ? sem._segmentOf(weekNo) : null;

      cols.push({
        monday,
        sem,
        weekNo,
        isExam: !!(seg && seg.type === "exam"),
      });
    }
    return cols;
  }

  /* ---------------------------- 表头分组 ---------------------------- */
  function majorityOf(col) {
    const month = {};
    const year = {};
    for (let i = 0; i < 7; i++) {
      const d = addDays(col.monday, i);
      const m = d.getMonth() + 1;
      const y = d.getFullYear();
      month[m] = (month[m] || 0) + 1;
      year[y] = (year[y] || 0) + 1;
    }
    const pick = (obj) =>
      Number(Object.keys(obj).sort((a, b) => obj[b] - obj[a])[0]);
    return { month: pick(month), year: pick(year) };
  }

  function groupColumns(cols, keyOf) {
    const groups = [];
    cols.forEach((c) => {
      const k = keyOf(c);
      const last = groups[groups.length - 1];
      if (last && last.key === k) {
        last.span++;
      } else {
        groups.push({ key: k, span: 1 });
      }
    });
    return groups;
  }

  function themeClass(sem) {
    return sem ? "c-" + sem.theme : "c-none";
  }

  /* ---------------------------- Vue 应用 ---------------------------- */
  const columns = buildColumns();

  createApp({
    data() {
      return {
        weekdays: WEEKDAYS,
        columns,

        /* 日期选中状态 */
        selKey: null,
        selRow: null,
        selCol: null,

        /* 车站与预售期 */
        stations: [],
        presale: { start: "", end: "" },

        /* 输入框 */
        fromQuery: "",
        toQuery: "",
        fromStation: null,
        toStation: null,
        showFrom: false,
        showTo: false,

        /* 查询结果 */
        selectedDate: "",
        loading: false,
        queried: false,
        error: "",
        trains: [],
        queryLabel: "",
        reqSeq: 0,
      };
    },

    computed: {
      tableWidth() {
        return LABEL_W + this.columns.length * CELL_W;
      },

      yearGroups() {
        return groupColumns(this.columns, (c) => String(majorityOf(c).year))
          .map((g, i) => ({
            span: g.span,
            cls: "y-" + (i % 5),
            label: g.key + "年",
          }));
      },

      bandGroups() {
        return groupColumns(this.columns, (c) =>
          c.sem ? c.sem.id : "__none__|" + majorityOf(c).year
        ).map((g) => {
          const sem = SEMESTERS.find((s) => s.id === g.key.split("|")[0]);
          return {
            span: g.span,
            sem,
            cls: themeClass(sem),
            label: sem ? sem.name : "未排期 · 待公布",
          };
        });
      },

      monthGroups() {
        const groups = groupColumns(this.columns, (c) => {
          const m = majorityOf(c);
          return m.month + "|" + (c.sem ? c.sem.theme : "none");
        }).map((g) => {
          const [month, theme] = g.key.split("|");
          return { span: g.span, cls: "c-" + theme, month: Number(month) };
        });

        let last = "";
        groups.forEach((g) => {
          const name = MONTH_NAME[g.month] || g.month + "月";
          g.label = String(g.month) === last ? "" : name;
          last = String(g.month);
        });
        return groups;
      },

      contentGroups() {
        return groupColumns(this.columns, (c) => {
          if (!c.sem) return "none|__none__|" + majorityOf(c).year;
          const seg = c.sem._segmentOf(c.weekNo);
          return (seg ? seg.type : "other") + "|" + c.sem.id + "|";
        }).map((g) => {
          const [type, semId] = g.key.split("|");
          const sem = SEMESTERS.find((s) => s.id === semId);
          const seg = sem ? sem.segments.find((s) => s.type === type) : null;
          return {
            span: g.span,
            cls: "content-cell " + themeClass(sem) + " type-" + type,
            text: seg ? seg.text : sem ? "—" : "未排期",
          };
        });
      },

      fromSuggestions() {
        return this.searchStations(this.fromQuery, this.fromStation);
      },

      toSuggestions() {
        return this.searchStations(this.toQuery, this.toStation);
      },

      presaleLabel() {
        if (!this.presale.end) return "";
        const [, m, d] = this.presale.end.split("-");
        return Number(m) + "月" + Number(d) + "日";
      },

      canQuery() {
        return !!(
          this.selectedDate &&
          this.fromStation &&
          this.toStation &&
          this.fromStation.c !== this.toStation.c
        );
      },
    },

    methods: {
      /* ---------- 日期单元格 ---------- */
      dayDate(col, rowIdx) {
        return addDays(col.monday, rowIdx);
      },

      dayKey(col, rowIdx) {
        return dateKey(this.dayDate(col, rowIdx));
      },

      dayNumber(col, rowIdx) {
        return this.dayDate(col, rowIdx).getDate();
      },

      holidayOf(col, rowIdx) {
        return col.sem ? col.sem._holidays.get(this.dayKey(col, rowIdx)) : null;
      },

      isToday(col, rowIdx) {
        return this.dayKey(col, rowIdx) === TODAY_KEY;
      },

      dayCellClass(col, rowIdx) {
        const cls = ["day-cell", themeClass(col.sem)];
        if (rowIdx >= 5) cls.push("weekend");
        if (col.isExam) cls.push("exam-week");
        if (!col.sem) {
          cls.push("uncovered");
        } else {
          if (this.holidayOf(col, rowIdx)) cls.push("holiday");
          if (this.isToday(col, rowIdx)) cls.push("today");
        }
        if (this.selKey === this.dayKey(col, rowIdx)) cls.push("selected");
        return cls;
      },

      weekCellClass(col) {
        const cls = ["week-num", themeClass(col.sem)];
        if (col.isExam) cls.push("exam-week");
        const seg = col.sem ? col.sem._segmentOf(col.weekNo) : null;
        if (seg && seg.vac) cls.push("vac-num");
        return cls;
      },

      weekLabel(col) {
        if (!col.sem) return "—";
        const seg = col.sem._segmentOf(col.weekNo);
        if (seg && seg.vac) return seg.vac + (col.weekNo - seg.from + 1);
        return col.weekNo;
      },

      /* ---------- 日期选择与查询 ---------- */
      selectDate(col, rowIdx, colIdx) {
        this.selKey = this.dayKey(col, rowIdx);
        this.selRow = rowIdx;
        this.selCol = colIdx;
        this.selectedDate = this.selKey;

        this.autoResolveStations();

        if (this.fromStation && this.toStation) {
          this.queryTrains();
        } else {
          this.loading = false;
          this.queried = true;
          this.trains = [];
          this.error = "请先选择出发地和到达地，再点击日期查询";
          const ref = !this.fromStation ? "fromInput" : "toInput";
          this.$nextTick(() => {
            const el = this.$refs[ref];
            if (el) el.focus();
          });
        }
      },

      queryTrains() {
        if (!this.selectedDate) return;

        if (!this.fromStation || !this.toStation) {
          this.error = "请先选择出发地和到达地";
          this.queried = true;
          this.trains = [];
          return;
        }
        if (this.fromStation.c === this.toStation.c) {
          this.error = "出发站与到达站不能相同";
          this.queried = true;
          this.trains = [];
          return;
        }

        const { start, end } = this.presale;
        if (start && this.selectedDate < start) {
          this.error = "该日期已过，无法查询";
          this.queried = true;
          this.trains = [];
          return;
        }
        if (end && this.selectedDate > end) {
          this.error = "该日期暂未开售，12306 当前预售至 " + this.presaleLabel;
          this.queried = true;
          this.trains = [];
          return;
        }

        const seq = ++this.reqSeq;
        this.loading = true;
        this.error = "";
        this.queried = true;

        const url =
          "/api/trains?date=" + encodeURIComponent(this.selectedDate) +
          "&from=" + encodeURIComponent(this.fromStation.c) +
          "&to=" + encodeURIComponent(this.toStation.c);

        fetch(url)
          .then((r) => r.json())
          .then((d) => {
            if (seq !== this.reqSeq) return;
            this.loading = false;
            if (d.presale) this.presale = d.presale;

            if (!d.ok) {
              if (d.code === "OUT_OF_PRESALE") {
                this.error = "该日期暂未开售，12306 当前预售至 " + this.presaleLabel;
              } else {
                this.error = d.message || "查询失败，请稍后重试";
              }
              this.trains = [];
              return;
            }

            this.trains = d.trains || [];
            this.queryLabel = d.from.name + " → " + d.to.name + " · " + d.date;
          })
          .catch(() => {
            if (seq !== this.reqSeq) return;
            this.loading = false;
            this.error = "网络异常，请稍后重试";
            this.trains = [];
          });
      },

      /* ---------- 车站输入 ---------- */
      searchStations(query, selected) {
        if (!query) return [];
        if (selected && selected.n === query) return [];
        const k = query.trim().toLowerCase();
        if (!k) return [];

        const out = [];
        for (const s of this.stations) {
          if (s.n.includes(k) || s.p.includes(k) || s.a.includes(k)) {
            out.push(s);
            if (out.length >= 8) break;
          }
        }
        return out;
      },

      onStationInput(which) {
        if (which === "from") this.showFrom = true;
        else this.showTo = true;
      },

      findStationByName(text) {
        const k = (text || "").trim();
        if (!k) return null;
        if (this.stations.length === 0) return null;
        const lower = k.toLowerCase();
        return (
          this.stations.find((s) => s.n === k) ||
          this.stations.find((s) => s.p === lower) ||
          this.stations.find((s) => s.a === lower) ||
          null
        );
      },

      autoResolveStations() {
        if (!this.fromStation) {
          const st = this.findStationByName(this.fromQuery);
          if (st) {
            this.fromStation = st;
            this.fromQuery = st.n;
          }
        }
        if (!this.toStation) {
          const st = this.findStationByName(this.toQuery);
          if (st) {
            this.toStation = st;
            this.toQuery = st.n;
          }
        }
      },

      resolveStation(which) {
        const q = which === "from" ? this.fromQuery : this.toQuery;
        const st = this.findStationByName(q);
        if (st) {
          this.chooseStation(which, st);
          return;
        }
        const list = which === "from" ? this.fromSuggestions : this.toSuggestions;
        if (list.length === 1) {
          this.chooseStation(which, list[0]);
        }
      },

      onBlurStation(which) {
        const q = which === "from" ? this.fromQuery : this.toQuery;
        const st = this.findStationByName(q);
        if (st) this.chooseStation(which, st);
        this.hideSuggest(which);
      },

      hideSuggest(which) {
        setTimeout(() => {
          if (which === "from") this.showFrom = false;
          else this.showTo = false;
        }, 120);
      },

      chooseStation(which, station) {
        if (which === "from") {
          this.fromStation = station;
          this.fromQuery = station.n;
          this.showFrom = false;
        } else {
          this.toStation = station;
          this.toQuery = station.n;
          this.showTo = false;
        }
        if (this.selectedDate && this.fromStation && this.toStation) {
          this.queryTrains();
        }
      },

      swapStations() {
        const st = this.fromStation;
        const q = this.fromQuery;
        this.fromStation = this.toStation;
        this.fromQuery = this.toQuery;
        this.toStation = st;
        this.toQuery = q;

        if (this.selectedDate && this.fromStation && this.toStation) {
          this.queryTrains();
        }
      },

      fmtSeat(v) {
        return v ? v : "—";
      },

      seatClass(v) {
        if (!v) return "seat-none";
        if (v === "有") return "seat-yes";
        if (v === "无") return "seat-no";
        return "seat-num";
      },

      /* ---------- 滚动 ---------- */
      scrollToToday() {
        const scroller = this.$refs.scroller;
        if (!scroller) return;

        const cell = scroller.querySelector(".day-cell.today");
        if (!cell) return;

        const box = scroller.getBoundingClientRect();
        const rect = cell.getBoundingClientRect();
        const offset = rect.left - box.left + scroller.scrollLeft;
        const target = offset - (scroller.clientWidth - rect.width) / 2;

        scroller.scrollLeft = Math.max(0, target);
      },

      bindWheelScroll() {
        const scroller = this.$refs.scroller;
        if (!scroller) return;

        scroller.addEventListener(
          "wheel",
          function (e) {
            if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;

            const max = scroller.scrollWidth - scroller.clientWidth;
            if (max <= 0) return;

            const atStart = scroller.scrollLeft <= 0;
            const atEnd = scroller.scrollLeft >= max - 1;
            if ((atEnd && e.deltaY > 0) || (atStart && e.deltaY < 0)) return;

            e.preventDefault();
            scroller.scrollLeft += e.deltaY;
          },
          { passive: false }
        );
      },
    },

    mounted() {
      fetch("/api/stations")
        .then((r) => r.json())
        .then((d) => {
          if (!d.ok) return;
          this.stations = d.stations || [];
          if (d.presale) this.presale = d.presale;
        })
        .catch(() => {});

      this.$nextTick(() => {
        this.scrollToToday();
        this.bindWheelScroll();
      });

      /* 等字体和布局稳定后再校正一次；用户已经自己滚过就别抢位置 */
      let userScrolled = false;
      const markUserScroll = () => { userScrolled = true; };
      window.addEventListener("wheel", markUserScroll, { passive: true });
      window.addEventListener("pointerdown", markUserScroll, { passive: true });
      window.addEventListener("keydown", markUserScroll, { passive: true });
      window.addEventListener("load", () => {
        if (!userScrolled) this.scrollToToday();
      });
    },
  }).mount("#app");
})();
