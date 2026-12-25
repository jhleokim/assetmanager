"""import_dieona.py 의 id 규칙 테스트.  실행: python3 -m unittest tools/import_dieona_test.py   (openpyxl 필요)"""
import contextlib, datetime as dt, importlib.util, io, json, os, sys, tempfile, unittest
from unittest import mock
import openpyxl

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("import_dieona", os.path.join(HERE, "import_dieona.py"))
tool = importlib.util.module_from_spec(spec); spec.loader.exec_module(tool)

def workbook(year, rows, rules=(("관리비", "", 150000, "10일", "계좌이체", ""),)):
    """템플릿에서 도구가 읽는 칸만 채운 파일. rows = [(월, 일, 내용, 금액)]"""
    wb = openpyxl.Workbook(); s = wb.active; s.title = "설정"
    s["C3"], s["E3"], s["G3"], s["C2"] = year, 1, 1, "신용카드"
    for r, (name, subs) in enumerate([("수입", ["월급"]), ("저축", ["적금"]), ("고정지출", ["주거비"]), ("식비", ["마트", "외식"])], 6):
        s.cell(r, 2).value = name
        for i, x in enumerate(subs): s.cell(r, 3 + i).value = x
    for m in range(1, 13):
        w = wb.create_sheet(str(m))
        for i, (_, day, memo, amt) in enumerate([x for x in rows if x[0] == m]):
            for c, v in zip(range(20, 27), (dt.date(year, m, day), memo, amt, "식비", "마트", "신용카드", "")): w.cell(30 + i, c).value = v
    w = wb.create_sheet("결제일 관리")
    for i, rule in enumerate(rules):
        for c, v in zip(range(3, 9), rule): w.cell(4 + i, c).value = v
    return wb

def convert(wb, name="가계부.xlsx"):
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, name); wb.save(path); out = io.StringIO()
        with mock.patch.object(sys, "argv", ["import_dieona.py", path]), contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            tool.main()
    return json.loads(out.getvalue())["ledger"]

ids = lambda items: [x["id"] for x in items]
ROWS = [(m, d, "장보기 %d" % d, 10000) for m in (1, 2) for d in (1, 2, 3)]

class ImportIds(unittest.TestCase):
    def test_다른_해_파일은_id가_겹치지_않는다(self):
        # 예전에는 파일마다 10,000,001 번부터라, 두 번째 파일이 첫 번째 파일의 기록을 덮어썼다 (이름이 같아도 마찬가지)
        a, b = convert(workbook(2025, ROWS)), convert(workbook(2026, ROWS, [("관리비", "", 160000, "10일", "계좌이체", "")]))
        self.assertEqual(len(a["entries"]), 6)
        self.assertFalse(set(ids(a["entries"])) & set(ids(b["entries"])))
        self.assertFalse(set(ids(a["recurring"])) & set(ids(b["recurring"])))

    def test_같은_파일은_이름이_바뀌어도_같은_id다(self):
        a, b = convert(workbook(2025, ROWS)), convert(workbook(2025, ROWS), "가계부 (1).xlsx")
        self.assertEqual(ids(a["entries"]), ids(b["entries"]))
        self.assertEqual(ids(a["recurring"]), ids(b["recurring"]))

    def test_줄을_끼워_넣거나_더해도_이미_있던_항목의_id는_그대로다(self):
        a, b = convert(workbook(2025, ROWS)), convert(workbook(2025, [(1, 1, "새로 끼운 줄", 5000)] + ROWS + [(3, 1, "3월", 7000)]))
        what = lambda led: {(x["id"], x["date"], x["memo"]) for x in led["entries"]}
        self.assertTrue(what(a) < what(b))
        self.assertEqual(len(b["entries"]), 8)

    def test_한_파일에_똑같은_줄이_둘이면_둘_다_남는다(self):
        a = convert(workbook(2025, [(1, 1, "커피", 4500), (1, 1, "커피", 4500)]))
        self.assertEqual(len(set(ids(a["entries"]))), 2)

    def test_앱이_매기는_id_자리를_침범하지_않는다(self):
        for x in convert(workbook(2025, ROWS))["entries"]:
            self.assertTrue(2 ** 48 <= x["id"] < 2 ** 49)          # app/store.js newId() 는 2^49 부터

if __name__ == "__main__":
    unittest.main()
