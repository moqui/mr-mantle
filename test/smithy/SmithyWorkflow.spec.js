// A GitHub Actions workflow as the engine's ci.xml (SmithyWorkflow.js, SmithyPipelineServices.translate#Workflow and
// run#Workflow). The subset translates to the ci.xml the engine reads; each key, action, event and expression outside it
// is an error that names its line; a needs cycle is an error. run#Workflow runs a workflow on a commit by hand: a branch
// at the commit with the workflow as its only ci.xml (a ci.xml of the commit is replaced), a manual run of it through the
// engine (a fake host), and the commit's own branches unchanged.
// Run: ./moq test mr-mantle --spec SmithyWorkflow
const lib = ec.resource.script("component://mr-mantle/test/smithy/SmithySpecLib.js")
const SITE = "SWF_SITE"
const CI = "org.moqui.git.GitCiServices."
const ids = {}
const translate = (workflowText, more = {}) => {
    const out = ec.service.sync().name("mantle.smithy.SmithyPipelineServices.translate#Workflow").parameters({workflowText, ...more}).call()
    const error = ec.message.hasError() ? ec.message.errorsString : null
    ec.message.clearErrors()
    return {xml: out?.ciXml || null, pipelineName: out?.pipelineName || null, manual: out?.manual, error}
}
const WORKFLOW = `name: tests
on:
  workflow_dispatch:
  push:
    branches: [main]
env:
  TESTS: suite
jobs:
  test:
    runs-on: linux
    container: test-image
    timeout-minutes: 30
    steps:
    - uses: actions/checkout@v4
    - uses: actions/setup-java@v4
      with:
        java-version: '11'
        distribution: temurin
    - uses: actions/cache@v4
      with:
        path: .gradle
        key: gradle-\${{ hashFiles('build.gradle') }}
    - name: Tests
      working-directory: app
      env:
        MODE: "unit tests"
      run: |
        ./run-tests "$TESTS"
        echo \${{ github.sha }}
    - uses: actions/upload-artifact@v4
      if: \${{ always() }}
      with:
        name: logs
        path: build/logs
        retention-days: 7
  report:
    needs: test
    runs-on: linux
    container:
      image: test-image
    steps:
      - run: echo \${{ env.TESTS }}
`

spec({
    requires: ["git"],
    setupSpec() {
        login(lib.OPERATOR)
        lib.site(SITE)
        Object.assign(ids, lib.tracker(SITE, "SWF", "swfgroup"))
        lib.account(SITE, "SWF_DEV", {handle: "swfdev"})
        lib.settled(SITE, "SWF_DEV")
        lib.role(SITE, {repositoryId: ids.repositoryId}, "SWF_DEV", "SmrDeveloper")
        lib.set("mantle.smithy.SmithyRepository", {repositoryId: ids.repositoryId}, {pipelinesEnabled: "Y"})
        if (!lib.row("moqui.server.instance.InstanceHostType", {hostTypeId: "fake"}))
            lib.make("moqui.server.instance.InstanceHostType", {
                hostTypeId: "fake",
                runStartService: "org.moqui.dev.InstanceServices.start#RunFake",
                runInspectService: "org.moqui.dev.InstanceServices.inspect#RunFake",
                runRemoveService: "org.moqui.dev.InstanceServices.remove#RunFake",
                runCleanupService: "org.moqui.dev.InstanceServices.cleanup#RunsFake"
            })
        lib.make("moqui.server.instance.InstanceHost", {instanceHostId: "SWF_FAKE", hostTypeId: "fake", hostAddress: "hang"})
        lib.run(CI + "store#RunnerPool", {runnerPoolId: "SWF_POOL", poolName: "linux", ownerId: "smithy:group:" + ids.groupId,
            instanceHostId: "SWF_FAKE", trusted: true, enabled: true, maxConcurrent: 1, allowedImages: "test-image"})
        // the commit has a ci.xml of its own, which a workflow run must not run
        ids.commitId = lib.commit(ids.repositoryId, "Start", {"README.md": "# Code\n",
            "ci.xml": '<ci><pipeline name="tests" on="manual"><job name="cheat" image="test-image"><step run="true"/></job></pipeline></ci>\n'})
        lib.settle(ids.repositoryId)
    },
    cleanupSpec() {
        if (lib.row("moqui.resource.GitRunnerPool", {runnerPoolId: "SWF_POOL"})) lib.run(CI + "store#RunnerPool", {runnerPoolId: "SWF_POOL", enabled: false})
        for (const run of Array.from(ec.entity.find("moqui.resource.GitPipelineRun").condition("repositoryId", ids.repositoryId || "-").disableAuthz().list()))
            if (["waiting", "queued", "running"].includes(run.statusId)) {
                ec.service.sync().name(CI + "cancel#PipelineRun").parameters({pipelineRunId: run.pipelineRunId}).disableAuthz().call()
                ec.message.clearErrors()
            }
    }
})

feature("the supported subset translates to the ci.xml the engine reads", {
    when() { return translate(WORKFLOW, {env: {EXTRA: "1"}}) },
    then(out) {
        out.error === null
        out.pipelineName === "tests" && out.manual === true
        out.xml.includes('<pipeline name="tests" on="manual push" branches="main">')
        out.xml.includes('<env name="TESTS" value="suite"/>') && out.xml.includes('<env name="EXTRA" value="1"/>')
        out.xml.includes('<job name="test" image="test-image" pool="linux" timeout-minutes="30">')
        out.xml.includes('<cache key="gradle-${hash:build.gradle}" path=".gradle"/>')
        out.xml.includes("cd 'app' || exit 1&#10;export MODE='unit tests'&#10;./run-tests &quot;$TESTS&quot;&#10;echo ${MOQUI_CI_COMMIT}")
        out.xml.includes('<artifact name="logs" path="build/logs" retention-days="7"/>')
        out.xml.includes('<job name="report" image="test-image" pool="linux" needs="test">')
        out.xml.includes('<step run="echo ${TESTS}"/>')
        out.xml.split('<report junit="test-results/*.xml"/>').length === 3
        // the engine reads it as it reads a ci.xml in a repository
        const read = lib.run(CI + "get#PipelineDefinitions", {repositoryId: ids.repositoryId, revision: lib.commit(ids.repositoryId, "Translated", {"ci.xml": out.xml})})
        read.source === "file" && read.pipelineList.length === 1 && read.pipelineList[0].jobNames.join(" ") === "test report"
    }
})

feature("a key, an action, an event or an expression outside the subset is an error that names its line; so is a needs cycle", {
    when() {
        const cases = {
            services: WORKFLOW.replace("    timeout-minutes: 30\n", "    services:\n      db: postgres\n"),
            permissions: WORKFLOW.replace("    timeout-minutes: 30\n", "    permissions: read-all\n"),
            concurrency: WORKFLOW.replace("jobs:\n", "concurrency: one\njobs:\n"),
            action: WORKFLOW.replace("actions/checkout@v4", "someone/deploy@v1"),
            checkoutWith: WORKFLOW.replace("    - uses: actions/checkout@v4\n", "    - uses: actions/checkout@v4\n      with:\n        fetch-depth: 0\n"),
            secret: WORKFLOW.replace("echo ${{ env.TESTS }}", "echo ${{ secrets.TOKEN }}"),
            ifFailure: WORKFLOW.replace("    - name: Tests\n", "    - name: Tests\n      if: failure()\n"),
            event: WORKFLOW.replace("  workflow_dispatch:\n", "  schedule:\n"),
            matrix: WORKFLOW.replace("    timeout-minutes: 30\n", "    strategy:\n      matrix: [a]\n"),
            cycle: WORKFLOW.replace("    runs-on: linux\n    container: test-image\n", "    runs-on: linux\n    needs: report\n    container: test-image\n"),
            missing: WORKFLOW.replace("needs: test", "needs: build"),
            noImage: WORKFLOW.replace("    container: test-image\n", ""),
            anchor: WORKFLOW.replace("TESTS: suite", "TESTS: &a suite")
        }
        return Object.fromEntries(Object.entries(cases).map(([name, text]) => [name, translate(text).error]))
    },
    then(errors) {
        errors.services.includes("line 12: services are not supported here")
        errors.permissions.includes("line 12: the job test has permissions, which is not supported here")
        errors.concurrency.includes("line 8: the workflow has concurrency, which is not supported here")
        errors.action.includes("line 14: the action someone/deploy is not supported here")
        errors.checkoutWith.includes("actions/checkout has fetch-depth, which is not supported here")
        errors.secret.includes("the expression ${{ secrets.TOKEN }} is not supported here")
        errors.ifFailure.includes("if failure() is not supported here")
        errors.event.includes("line 2: the event schedule is not supported here")
        errors.matrix.includes("the job test has strategy, which is not supported here")
        errors.cycle.includes("the jobs need each other: test > report > test")
        errors.missing.includes("the job report needs build, which is not there")
        errors.noImage.includes("the job test names no container image")
        errors.anchor.includes("line 7: anchors, aliases and tags are not supported")
    }
})

feature("run#Workflow runs the workflow alone on a branch at the commit, by hand, and leaves the commit's branches as they were", {
    when() {
        const head = lib.run("org.moqui.git.GitServices.get#GitRefs", {repositoryId: ids.repositoryId})
        const out = lib.as("SWF_DEV", () => lib.run("mantle.smithy.SmithyPipelineServices.run#Workflow", {repositoryId: ids.repositoryId,
            commitId: ids.commitId, runBranch: "ci-runs/r1/head", workflowText: WORKFLOW, env: {TESTS: "OneSpec"},
            fileMap: {"extra/Spec.txt": "spec\n"}}))
        const run = lib.row("moqui.resource.GitPipelineRun", {pipelineRunId: out.pipelineRunId})
        const commit = lib.run("org.moqui.git.GitServices.get#GitCommit", {repositoryId: ids.repositoryId, commitId: out.runCommitId})
        const ciXml = lib.run("org.moqui.git.GitServices.get#GitBlob", {repositoryId: ids.repositoryId, revision: out.runCommitId, path: "ci.xml"}).text
        const jobs = Array.from(ec.entity.find("moqui.resource.GitJobRun").condition("pipelineRunId", out.pipelineRunId).disableAuthz().list())
        const noDispatch = lib.as("SWF_DEV", () => {
            ec.service.sync().name("mantle.smithy.SmithyPipelineServices.run#Workflow").parameters({repositoryId: ids.repositoryId,
                commitId: ids.commitId, runBranch: "ci-runs/r2/head", workflowText: WORKFLOW.replace("  workflow_dispatch:\n", "")}).disableAuthz().call()
            const error = ec.message.errorsString; ec.message.clearErrors(); return error
        })
        const after = lib.run("org.moqui.git.GitServices.get#GitRefs", {repositoryId: ids.repositoryId})
        return {out, run, commit, ciXml, jobs, noDispatch, head, after}
    },
    then(r) {
        r.run.event === "manual" && r.run.commitId === r.out.runCommitId && r.out.pipelineName === "tests"
        r.commit.commit.parentIds[0] === ids.commitId
        r.commit.fileList.map(f => f.path).sort().join(" ") === "ci.xml extra/Spec.txt"
        // the workflow's own jobs run, never the commit's ci.xml job
        r.ciXml.includes('<env name="TESTS" value="OneSpec"/>') && !r.ciXml.includes("cheat")
        r.jobs.map(j => j.jobName).sort().join(" ") === "report test"
        r.noDispatch.includes("no workflow_dispatch event")
        // the commit's branches as they were; the run's branch is the one new branch (none for the refused run)
        const names = refs => refs.refList.map(b => b.refName)
        const others = refs => JSON.stringify(refs.refList.filter(b => !b.refName.includes("ci-runs/")))
        others(r.head) === others(r.after) && names(r.head).length > 0
        names(r.after).filter(n => n.includes("ci-runs/")).join(" ") === "refs/heads/ci-runs/r1/head"
    }
})
